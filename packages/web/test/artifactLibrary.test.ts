import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"
import type { ArtifactRoute } from "../src/appRoute"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

const item = (id: string, owner: string, fields: object = {}) => ({
  artifact_id: id, title: "Page " + id, updated_at: new Date().toISOString(), visibility: "private", can_edit: false,
  owner_user_id: owner, owner_user_email: owner + "@example.com", shared_via: null, shared_with: [], ...fields,
})

async function mountLibrary(t: TestContext, { wide = true, path = "/artifacts", list }: { wide?: boolean; path?: string; list: (params: URLSearchParams) => unknown }) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost" + path })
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
  // The app fetches the Markdown renderer together with the library, so a page is drawn as soon as it opens.
  await (await server.ssrLoadModule("/components/LazyMarkdown.tsx") as typeof import("../src/components/LazyMarkdown")).loadMarkdown()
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
  const search = () => container.querySelector<HTMLInputElement>("input[type=search]")!
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search(), value)
    search().dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  return { window, container, settle, rows, search, type }
}

test("the library lists every page in reach and narrows it by search, from: and arrow keys", async t => {
  const all = [item("a", "ana", { shared_via: { kind: "direct" } }), item("b", "me", { can_edit: true, shared_with: [{ user_id: "bo" }, { user_id: "cy" }] }),
    item("c", "bo", { visibility: "team", shared_via: { kind: "team", team_alias: "Core" } }), item("d", "me", { can_edit: true })]
  const { window, container, settle, rows, search, type } = await mountLibrary(t, { list: params => ({
    artifacts: all.filter(row => !params.get("owner") || row.owner_user_id === params.get("owner")),
    next_offset: null,
  }) })
  await settle(() => container.querySelector(".artifact-viewer h1")?.textContent === "Body a")
  assert.equal(window.location.pathname, "/artifacts", "previewing the newest page keeps the library URL")
  assert.equal(container.querySelector(".artifact-nav"), null, "the one list needs no sidebar")
  assert.deepEqual(rows().map(row => row.dataset.artifact), ["a", "b", "c", "d"])
  assert.match(rows()[0].textContent!, /ana·Sent to you/)
  assert.match(rows()[1].textContent!, /me·bo \+1/, "every row names its creator")

  await act(async () => { rows()[0].dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })) })
  assert.equal(window.location.pathname, "/artifacts/b")
  assert.equal(window.document.activeElement, rows()[1])
  await settle(() => container.querySelector(".artifact-viewer h1")?.textContent === "Body b")

  await type("p")
  await type("pa")
  assert.equal(search().value, "pa")
  await act(async () => rows()[0].click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
  assert.equal(window.location.pathname + window.location.search, "/artifacts/a?q=pa", "a page opened right after typing stays open")
  await type("pag")
  await type("pa")
  assert.equal(search().value + window.location.search, "pa?q=pa", "undoing a letter at once sticks")
  await type("pag")
  await act(async () => window.history.back())
  await settle(() => search().value === "pa")
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
  assert.equal(window.location.search, "?q=pa", "going back drops the unfinished search")

  await type("from:bo")
  await settle(() => rows().length === 1 && rows()[0].dataset.artifact === "c")
  assert.equal(window.location.search, "?q=from%3Abo", "a person is a search filter")
  assert.match(rows()[0].textContent!, /bo·Core/)
  await type("from:nobody")
  await settle(() => /No matching artifacts/.test(container.textContent!))
  await type("")
  await settle(() => rows().length === 4)
})

test("a page without matches moves on to the next one, and a narrow screen opens on the list", async t => {
  const offsets: string[] = []
  const { container, settle, rows, type } = await mountLibrary(t, { wide: false, list: params => {
    offsets.push((params.get("search") ?? "") + params.get("offset")!)
    if (params.get("search") === "none") return { artifacts: [], next_offset: null }
    if (params.get("search")) return params.get("offset") === "0" ? { artifacts: [], next_offset: 100 } : { artifacts: [item("y", "ana")], next_offset: null }
    return offsets.length < 3 ? { artifacts: [], next_offset: offsets.length * 100 } : { artifacts: [item("z", "ana")], next_offset: null }
  } })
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

for (const wide of [true, false]) test(`a link to one page opens it without the list on a ${wide ? "wide" : "narrow"} screen`, async t => {
  let loads = 0
  const { window, container, settle, rows, search } = await mountLibrary(t, { wide, path: "/artifacts/b", list: () => {
    loads++
    return { artifacts: [item("a", "ana"), item("b", "ana")], next_offset: null }
  } })
  const button = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)
  await settle(() => container.querySelector(".artifact-viewer h1")?.textContent === "Body b")
  assert.ok(!search(), "the list stays out of the way")
  assert.ok(!button("Next artifact"), "one page has nothing to step through")
  assert.equal(loads, 0, "the list is not fetched until it is shown")

  await act(async () => button(wide ? "Show list" : "All artifacts")!.click())
  await settle(() => rows().length === 2)
  assert.equal(window.location.pathname, wide ? "/artifacts/b" : "/artifacts")
  await act(async () => rows()[0].click())
  await settle(() => container.querySelector(".artifact-viewer h1")?.textContent === "Body a")
  assert.equal(rows().length, 2, "a page picked from the list keeps the list")
})

test("going back to the list after reloading a page keeps the list for the next pick", async t => {
  const { window, container, settle, rows } = await mountLibrary(t, { path: "/artifacts/b", list: () => ({
    artifacts: [item("a", "ana"), item("b", "ana")], next_offset: null,
  }) })
  await settle(() => container.querySelector(".artifact-viewer h1")?.textContent === "Body b")
  await act(async () => {
    window.history.replaceState(null, "", "/artifacts")
    window.dispatchEvent(new window.PopStateEvent("popstate"))
  })
  await settle(() => rows().length === 2)
  await act(async () => rows()[1].click())
  await settle(() => window.location.pathname === "/artifacts/b")
  assert.equal(rows().length, 2)
})
