import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

const session = { id: "s1", title: "Fix the login page", status: "running" as const, harnessId: "claude-code", modelId: "anthropic/claude" }
const notes = { plugin: "acme-notes", id: "notes", title: "Notes", entry: "https://acme-notes.plugins.example/notes.html",
  requested: ["session.read.meta", "session.read.transcript"], approved: ["session.read.meta"] }

async function mount(t: TestContext, panel = notes) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://moyai.example/sessions/s1" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = {
    window, document: window.document, location: window.location,
    addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { registerFramedPanel } = await server.ssrLoadModule("/components/PluginPanel.tsx") as typeof import("../src/components/PluginPanel")
  const { sessionSidePanel } = await server.ssrLoadModule("/components/sessionSidePanel.ts") as typeof import("../src/components/sessionSidePanel")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => root.unmount()))
  const before = sessionSidePanel.list().length
  const remove = registerFramedPanel(panel)
  const slot = sessionSidePanel.list().at(-1)!
  assert.equal(sessionSidePanel.list().length, before + 1)
  cleanup.push(() => {
    remove()
    assert.equal(sessionSidePanel.list().length, before, "removing the plugin takes its panel out of the slot")
  })
  const closed: boolean[] = []
  await act(async () => {
    root.render(React.createElement(slot.Panel, { session, expanded: false, onExpand: () => {}, onClose: () => closed.push(true) } as never))
  })
  return { container, slot, closed }
}

test("a third-party panel renders in a sandboxed frame with Moyai's own chrome around it", { timeout: 20000 }, async t => {
  const { container, slot, closed } = await mount(t)
  assert.equal(slot.id, "plugin:acme-notes:notes")
  assert.equal(slot.title, "Notes", "the details card names its row after the panel")
  assert.equal(slot.available({ canShowFiles: false, hasSessionItems: false, pullRequests: [] }), true)

  const frame = container.querySelector("iframe")!
  assert.equal(frame.getAttribute("sandbox"), "allow-scripts")
  assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer")
  assert.equal(frame.getAttribute("allow"), "")
  assert.equal(frame.getAttribute("src"), "https://acme-notes.plugins.example/notes.html", "no token, cookie or session in the address")
  assert.equal(frame.getAttribute("srcdoc"), null)
  assert.equal(frame.title, "Notes")

  const sandboxed = container.querySelector(".plugin-panel-sandboxed")!
  assert.equal(sandboxed.textContent?.trim(), "Sandboxed")
  assert.equal(sandboxed.getAttribute("title"), "acme-notes runs in a sandboxed frame. It can read this session’s ID, title, status, harness and model, and nothing else.")
  container.querySelector<HTMLButtonElement>('button[aria-label="Close notes"]')!.click()
  assert.deepEqual(closed, [true])
})

test("a panel on the app's own origin is never framed", { timeout: 20000 }, async t => {
  const { container } = await mount(t, { ...notes, entry: "https://moyai.example/plugins/notes.html", requested: [], approved: ["session.read.meta"] })
  assert.equal(container.querySelector("iframe"), null)
  assert.match(container.querySelector("[role=alert]")!.textContent ?? "", /not served from a plugin address/)
  assert.match(container.querySelector(".plugin-panel-sandboxed")!.getAttribute("title") ?? "", /It cannot read anything from this session\.$/)
})

test("the details card has a row for each titled panel, and the row opens it", { timeout: 20000 }, async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://moyai.example/sessions/s1" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  for (const [key, value] of Object.entries({ window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { SessionDetails } = await server.ssrLoadModule("/components/SessionDetails.tsx") as typeof import("../src/components/SessionDetails")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => root.unmount()))
  const opened: string[] = []
  const details = (panels?: { id: string; title: string; onOpen: () => void }[]) => React.createElement(SessionDetails, {
    session, rows: { children: [], desktop: false, workspace: false, workspaceReady: false, pause: false, changes: false },
    computer: { open: false }, files: [], busy: false, desktopBusy: false, panels,
    onComputer() {}, onWorkspace() {}, onCheckpoint() {}, onSelectSession() {},
  } as never)
  await act(async () => { root.render(details()) })
  assert.equal(container.querySelector('section[aria-label="Plugins"]'), null, "no section when no plugin has a panel")
  await act(async () => { root.render(details([{ id: "plugin:acme-notes:notes", title: "Notes", onOpen: () => opened.push("notes") }])) })
  const row = container.querySelector<HTMLButtonElement>('section[aria-label="Plugins"] button.details-row')!
  assert.equal(row.textContent, "Notes")
  await act(async () => row.click())
  assert.deepEqual(opened, ["notes"])
})

test("the app registers the panels the server lists, and drops them when it goes", { timeout: 20000 }, async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://moyai.example/sessions/s1" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  const listed = [{ ...notes, id: "notes" }, { plugin: "", id: "x", title: "No plugin", entry: "https://x.plugins.example/x.html", requested: [], approved: [] }]
  const requests: string[] = []
  const backend = { down: false }
  const globals = {
    window, document: window.document, location: window.location, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: unknown) => {
      requests.push(String(input))
      return backend.down ? new Response(JSON.stringify({ error: "down" }), { status: 503 }) : new Response(JSON.stringify({ panels: listed }))
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { usePluginPanels } = await server.ssrLoadModule("/components/PluginPanel.tsx") as typeof import("../src/components/PluginPanel")
  const { sessionSidePanel } = await server.ssrLoadModule("/components/sessionSidePanel.ts") as typeof import("../src/components/sessionSidePanel")
  const { QueryClient, QueryClientProvider, focusManager } = await import("@tanstack/react-query")
  const { createRoot } = await import("react-dom/client")
  const ids = () => sessionSidePanel.list().map(entry => entry.id).filter(id => id.startsWith("plugin:"))
  const View = () => { usePluginPanels(); return null }
  // The app's own defaults, which turn focus refetches off.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, networkMode: "always" } } })
  // A failed check must not leave a mounted view or the query cache's timers holding the process open.
  cleanup.push(() => client.clear())
  const mountView = async () => {
    const root = createRoot(document.querySelector("#root")!.appendChild(document.createElement("div")))
    cleanup.push(() => act(async () => root.unmount()))
    await act(async () => { root.render(React.createElement(QueryClientProvider, { client }, React.createElement(View))) })
    return root
  }
  /** Leaves the tab and comes back, then waits for what that should change. */
  const refocus = async (done: () => boolean) => {
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true) })
    for (let i = 0; i < 200 && !done(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
  const first = await mountView()
  for (let i = 0; i < 200 && !ids().length; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.deepEqual(requests, ["/api/plugin-panels"])
  assert.deepEqual(ids(), ["plugin:acme-notes:notes"], "a listing without a plugin name is dropped")
  // Coming back to the tab reads the list again, so an approval an admin took back does not stay in an open tab.
  listed.length = 0
  await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true) })
  for (let i = 0; i < 200 && ids().length; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.deepEqual(requests, ["/api/plugin-panels", "/api/plugin-panels"])
  assert.deepEqual(ids(), [], "a panel the server no longer lists leaves the slot")
  listed.push({ ...notes, id: "notes" })
  await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true) })
  for (let i = 0; i < 200 && !ids().length; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.deepEqual(ids(), ["plugin:acme-notes:notes"])
  // Another panel joins the list. The one that did not change keeps its registration, and so its frame.
  const kept = sessionSidePanel.get("plugin:acme-notes:notes")
  listed.push({ ...notes, id: "more", title: "More" })
  await refocus(() => ids().length === 2)
  assert.deepEqual(ids(), ["plugin:acme-notes:notes", "plugin:acme-notes:more"])
  assert.equal(sessionSidePanel.get("plugin:acme-notes:notes"), kept)
  // Its approval changes: that one is replaced, under the same id.
  listed[0] = { ...notes, id: "notes", approved: [] }
  await refocus(() => sessionSidePanel.get("plugin:acme-notes:notes") !== kept)
  assert.deepEqual(ids().sort(), ["plugin:acme-notes:more", "plugin:acme-notes:notes"])
  // The list cannot be read. An older answer is not proof of what is approved now, so nothing stays.
  backend.down = true
  await refocus(() => !ids().length)
  assert.deepEqual(ids(), [], "a failed read leaves nothing registered")
  backend.down = false
  listed.length = 0
  listed.push({ ...notes, id: "notes" })
  await refocus(() => ids().length === 1)
  assert.deepEqual(ids(), ["plugin:acme-notes:notes"])
  // Two holders can be mounted at once. The panel stays until the last one goes.
  const second = await mountView()
  assert.deepEqual(ids(), ["plugin:acme-notes:notes"])
  await act(async () => first.unmount())
  assert.deepEqual(ids(), ["plugin:acme-notes:notes"])
  await act(async () => second.unmount())
  assert.deepEqual(ids(), [])
})
