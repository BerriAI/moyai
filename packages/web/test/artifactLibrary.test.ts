import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "vite"
import type { ArtifactRoute } from "../src/appRoute"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

const item = (id: string, owner: string, fields: object = {}) => ({
  artifact_id: id, title: "Page " + id, updated_at: new Date().toISOString(), visibility: "private", can_edit: false,
  owner_user_id: owner, owner_user_email: owner + "@example.com", shared_via: null, shared_with: [], ...fields,
})

async function mountLibrary(t: TestContext, { wide = true, list }: { wide?: boolean; list: (params: URLSearchParams) => unknown }) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/artifacts" })
  const cleanup: (() => unknown)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  const observer = (entry: object) => class {
    constructor(private notify: (entries: object[]) => void) {}
    observe() { queueMicrotask(() => this.notify([entry])) }
    disconnect() {}
  }
  Object.assign(window, { matchMedia: () => ({ matches: wide, addEventListener() {}, removeEventListener() {} }) })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const globals = {
    window, document: window.document, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement,
    HTMLIFrameElement: window.HTMLIFrameElement, Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    ResizeObserver: observer({ contentRect: { width: 66 } }), IntersectionObserver: observer({ isIntersecting: true }),
    fetch: async (url: string) => {
      const { pathname, searchParams } = new URL(url, "http://localhost")
      const id = pathname.split("/")[3]
      return Response.json(id ? { ...item(id, "ana"), source: { format: "markdown", content: "# Body " + id } } : list(searchParams))
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { ArtifactLibrary } = await server.ssrLoadModule("/components/ArtifactLibrary.tsx") as typeof import("../src/components/ArtifactLibrary")
  const { useAppRoute } = await server.ssrLoadModule("/routing/index.ts") as typeof import("../src/routing")
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query")
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  cleanup.push(() => client.clear())
  const { BrowserRouter } = await import("react-router")
  const { createRoot } = await import("react-dom/client")
  function Page() {
    const { route, navigate } = useAppRoute(false)
    return React.createElement(ArtifactLibrary, { route: route as ArtifactRoute, navigate })
  }
  const container = window.document.querySelector<HTMLElement>("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => root.unmount()))
  await act(async () => root.render(React.createElement(BrowserRouter, { useTransitions: false }, React.createElement(QueryClientProvider, { client }, React.createElement(Page)))))
  const settle = async (done: () => unknown) => {
    for (let i = 0; i < 200 && !done(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.ok(done(), container.textContent!)
  }
  const rows = () => [...container.querySelectorAll<HTMLElement>("[data-artifact]")]
  const link = (name: string) => [...container.querySelectorAll<HTMLElement>(".artifact-nav a")].find(node => node.textContent!.endsWith(name))!
  const search = () => container.querySelector<HTMLInputElement>("input[type=search]")!
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search(), value)
    search().dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  return { window, container, settle, rows, link, search, type }
}

test("the library previews a page beside the list and narrows it by section, person and arrow keys", async t => {
  const all = [item("a", "ana", { shared_via: { kind: "direct" } }), item("b", "me", { shared_with: [{ user_id: "bo" }, { user_id: "cy" }] }),
    item("c", "bo", { visibility: "team", shared_via: { kind: "team", team_alias: "Core" } }), item("d", "me")]
  const { window, container, settle, rows, link, search, type } = await mountLibrary(t, { list: params => ({
    artifacts: all.filter(row => (params.get("view") === "mine") === (row.owner_user_id === "me") && (!params.get("owner") || row.owner_user_id === params.get("owner"))),
    next_offset: null,
  }) })
  await settle(() => container.querySelector(".artifact-viewer h1")?.textContent === "Body b")
  assert.equal(window.location.pathname, "/artifacts", "previewing the newest page keeps the library URL")
  assert.equal(link("Everyone’s artifacts"), undefined, "only a gateway admin is offered every page")
  assert.equal(link("All"), undefined, "the library opens on this person's own pages")
  assert.deepEqual(rows().map(row => row.dataset.artifact), ["b", "d"])
  assert.match(rows()[0].textContent!, /bo \+1/)
  assert.doesNotMatch(rows()[0].textContent!, /me·/)

  await act(async () => { rows()[0].dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })) })
  assert.equal(window.location.pathname, "/artifacts/d")
  assert.equal(window.document.activeElement, rows()[1])
  await settle(() => container.querySelector(".artifact-viewer h1")?.textContent === "Body d")

  await type("p")
  await type("pa")
  assert.equal(search().value, "pa")
  await act(async () => rows()[0].click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
  assert.equal(window.location.pathname + window.location.search, "/artifacts/b?q=pa", "a page opened right after typing stays open")
  await type("pag")
  await type("pa")
  assert.equal(search().value + window.location.search, "pa?q=pa", "undoing a letter at once sticks")
  await type("pag")
  await act(async () => window.history.back())
  await settle(() => search().value === "pa")
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
  assert.equal(window.location.search, "?q=pa", "going back drops the unfinished search")

  await act(async () => link("Shared with me").click())
  await settle(() => rows().length === 2)
  assert.equal(search().value, "")
  assert.match(rows()[0].textContent!, /ana·Sent to you/)
  assert.equal(link("bo"), undefined, "people are a search filter, not sidebar links")

  await type("from:bo")
  await settle(() => rows().length === 1 && rows()[0].dataset.artifact === "c")
  assert.equal(window.location.search, "?view=shared-with-me&q=from%3Abo", "a person narrows what was shared with you")
  assert.match(rows()[0].textContent!, /bo·Core/)

  await act(async () => link("Created by me").click())
  await settle(() => rows()[0]?.dataset.artifact === "b")
  assert.equal(window.location.pathname + window.location.search, "/artifacts", "your own pages are the library's front page")
})

test("a page without matches moves on to the next one, and a narrow screen opens on the list", async t => {
  const offsets: string[] = []
  const { container, settle, rows, link, type } = await mountLibrary(t, { wide: false, list: params => {
    if (params.get("view") !== "everyone") return { artifacts: [], next_offset: null }
    offsets.push(params.get("search") + params.get("offset")!)
    if (params.get("search") === "none") return { artifacts: [], next_offset: null }
    if (params.get("search")) return params.get("offset") === "0" ? { artifacts: [], next_offset: 100 } : { artifacts: [item("y", "ana")], next_offset: null }
    return offsets.length < 3 ? { artifacts: [], next_offset: offsets.length * 100 } : { artifacts: [item("z", "ana")], next_offset: null }
  } })
  await settle(() => /Pages you publish will appear here/.test(container.textContent!))
  await act(async () => link("Open to everyone").click())
  await settle(() => rows().length === 1)
  assert.deepEqual(offsets, ["0", "100", "200"])
  assert.equal(container.querySelector("aside.artifact-viewer"), null)
  await type("y")
  await settle(() => rows()[0]?.dataset.artifact === "y")
  assert.deepEqual(offsets.slice(3), ["y0", "y100"], "a search continues past an empty page too")
  await type("none")
  await settle(() => /No matching artifacts/.test(container.textContent!))
  await type("y")
  assert.match(container.textContent!, /Loading artifacts/, "the last search's empty result does not answer this one")
  await settle(() => rows()[0]?.dataset.artifact === "y")
})

test("only a gateway admin is offered everyone's artifacts, and from: narrows that list", async t => {
  const { window, settle, rows, link, type } = await mountLibrary(t, { list: params => ({
    artifacts: params.get("view") !== "manage" ? [item("a", "me")]
      : [item("a", "me"), item("b", "bo")].filter(row => !params.get("owner") || row.owner_user_id === params.get("owner")),
    next_offset: null, can_manage: true,
  }) })
  await settle(() => link("Everyone’s artifacts"))
  assert.equal(rows().length, 1, "an admin still opens on their own pages")
  assert.equal(link("bo"), undefined)
  await act(async () => link("Everyone’s artifacts").click())
  await settle(() => rows().length === 2)
  assert.equal(window.location.search, "?view=manage")
  assert.equal(link("bo"), undefined, "owners never become sidebar links")
  await type("from:bo")
  await settle(() => rows().length === 1 && rows()[0].dataset.artifact === "b")
  assert.equal(window.location.search, "?view=manage&q=from%3Abo")
})
