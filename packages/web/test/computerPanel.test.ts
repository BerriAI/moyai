import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

async function panel(t: TestContext) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const streams: { url: URL; connect?: () => void }[] = []
  const globals = {
    window, document: window.document, location: window.location, Event: window.Event,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    MutationObserver: window.MutationObserver, computerStreams: streams, IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({
    configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom",
    ssr: { noExternal: ["@novnc/novnc"] },
    plugins: [{
      name: "desktop-client", enforce: "pre",
      resolveId: id => id === "@novnc/novnc" ? "\0desktop-client" : undefined,
      load: id => id === "\0desktop-client" ? `export default class {
        constructor(_, url) { this.stream = { url: new URL(url) }; globalThis.computerStreams.push(this.stream) }
        addEventListener(name, listener) { if (name === "connect") this.stream.connect = listener }
        focus() {}
        disconnect() {}
      }` : undefined,
    }],
  })
  cleanup.push(() => server.close())
  const { ComputerPanel } = await server.ssrLoadModule("/components/ComputerPanel.tsx") as typeof import("../src/components/ComputerPanel")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => root.unmount()))
  return { streams, container, root, ComputerPanel }
}

test("the Computer panel offers personal subscriptions only when asked", async t => {
  const { container, root, ComputerPanel } = await panel(t)
  const computer = {
    state: { subscriptions: true, available: true, running: true, controlled: false, recording: false, request: null as unknown, media: [] },
    supported: true, open: true, show() {}, expanded: false, setExpanded() {}, error: "", busy: false, sync: async () => true,
  }
  const render = () => act(async () => {
    const props = { computer, session: { id: "session", writerEpoch: 1 } } as unknown as Parameters<typeof ComputerPanel>[0]
    root.render(React.createElement(ComputerPanel, props))
  })
  const card = () => container.querySelector("[aria-label='Personal subscriptions']")
  const offer = () => container.querySelector<HTMLButtonElement>("button[aria-label='Use your subscription']")

  await render()
  assert.equal(card(), null, "the card must not show on every desktop")
  assert.equal(offer()!.getAttribute("aria-pressed"), "false")
  await act(async () => offer()!.click())
  assert.match(card()!.textContent!, /Claude via Claude Code.*ChatGPT via Codex/)
  assert.equal(offer()!.getAttribute("aria-pressed"), "true")
  await act(async () => offer()!.click())
  assert.equal(card(), null)

  // A handoff request takes the place of the offer.
  await act(async () => offer()!.click())
  computer.state = { ...computer.state, request: { id: "request", reason: "Sign in to the app", signIn: true } }
  await render()
  assert.equal(card(), null)
  assert.equal(offer()!.disabled, true)
  assert.ok(container.querySelector("[aria-label='Handoff request']"))

  // A runner that does not offer subscriptions shows no way to open the card.
  computer.state = { ...computer.state, subscriptions: false, request: null }
  await render()
  assert.equal(offer(), null)
  assert.equal(card(), null)
})

test("a hidden Computer panel never restarts a subscription session", async t => {
  const { streams, container, root, ComputerPanel } = await panel(t)
  let release = (_: boolean) => {}
  const released = new Promise<boolean>(resolve => { release = resolve })
  const computer = {
    state: { subscriptions: true, available: true, running: true, controlled: false, recording: false, request: null, media: [] },
    supported: true, open: true, show() {}, expanded: false, setExpanded() {}, error: "", busy: false,
    sync: async (action?: { action: string }) => action?.action === "release" ? released : true,
  }
  const render = (mode: "visible" | "hidden") => act(async () => {
    const props = { computer, session: { id: "session", writerEpoch: 1 } } as unknown as Parameters<typeof ComputerPanel>[0]
    root.render(React.createElement(React.Activity, { mode, children: React.createElement(ComputerPanel, props) }))
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  const modes = () => streams.map(stream => stream.url.searchParams.get("mode"))
  const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.includes(label))

  // Bounded wait for the stream client to load; a fixed sleep flakes on loaded CI runners.
  const connected = async (count: number) => {
    for (let i = 0; i < 500 && streams.length < count; i++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    }
  }

  await render("visible")
  await connected(1)
  assert.deepEqual(modes(), ["view"])
  assert.equal(button("Claude via Claude Code"), undefined)
  await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label='Use your subscription']")!.click())
  await act(async () => button("Claude via Claude Code")!.click())
  await connected(2)
  assert.deepEqual(modes(), ["view", "claude"])
  await act(async () => streams[1]!.connect!())
  assert.ok(button("End session"))

  await render("hidden")
  await render("visible")
  await connected(3)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
  assert.deepEqual(modes(), ["view", "claude", "view"])
  assert.equal(container.querySelector("[role=status]")!.textContent, "View only")
  assert.ok(button("Claude via Claude Code"))

  // A release still in flight must finish before a new session can start.
  await act(async () => button("Claude via Claude Code")!.click())
  await connected(4)
  await act(async () => streams[3]!.connect!())
  await act(async () => button("End session")!.click())
  await render("hidden")
  await render("visible")
  assert.equal(button("Claude via Claude Code")!.disabled, true)
  assert.equal(button("Take control")!.disabled, true)
  await act(async () => release(true))
  assert.equal(button("Claude via Claude Code")!.disabled, false)
  assert.equal(container.querySelector("[role=status]")!.textContent, "View only")
})


test("the local Computer panel sets up access to this Mac without starting a remote desktop", async t => {
  const { streams, container, root, ComputerPanel } = await panel(t)
  const actions: string[] = []
  const changes: boolean[] = []
  const computer = {
    state: {
      subscriptions: true, available: true, running: true, controlled: false, recording: false, request: null,
      media: [{ id: "capture", kind: "screenshot", createdAt: "2026-01-01T12:00:00Z" }],
      local: { platform: "macos", permissions: "unknown", message: "" },
    },
    supported: true, open: true, show(value: boolean) { changes.push(value) }, expanded: false, setExpanded() {}, error: "", busy: false,
    async sync(action?: { action: string }) { if (action) actions.push(action.action); return true },
  }
  const render = () => act(async () => {
    const props = { computer, session: { id: "session", writerEpoch: 1 } } as unknown as Parameters<typeof ComputerPanel>[0]
    root.render(React.createElement(ComputerPanel, props))
  })
  const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent === label)

  await render()
  assert.match(container.textContent!, /This Mac/)
  assert.match(container.textContent!, /apps running on this Mac, including your current browser/)
  assert.match(container.textContent!, /hasn’t been checked yet/)
  assert.match(container.textContent!, /Screenshot at/)
  assert.deepEqual(streams, [])
  assert.equal(container.querySelector(".desktop-stage"), null)
  assert.equal(container.querySelector("[aria-label='Personal subscriptions']"), null)
  assert.equal(container.querySelector("[aria-label='Use your subscription']"), null)
  for (const label of ["Take control", "Open desktop", "Screenshot", "Record", "Claude via Claude Code", "ChatGPT via Codex"]) {
    assert.equal(button(label), undefined, label)
  }
  assert.deepEqual(actions, [], "rendering the local panel must not request native permissions")
  await act(async () => button("Set up computer access")!.click())
  await act(async () => button("Check access")!.click())
  assert.deepEqual(actions, ["permissions", "open"])

  computer.state.local.permissions = "required"
  computer.state.local.message = "Enable Screen Recording for Open Computer Use."
  await render()
  assert.match(container.querySelector("[role=status]")!.textContent!, /needs permission/)
  assert.match(container.textContent!, /Enable Screen Recording for Open Computer Use/)
  assert.ok(button("Set up computer access"))

  computer.busy = true
  await render()
  assert.equal(button("Set up computer access")!.disabled, true)
  assert.equal(button("Check access")!.disabled, true)
  assert.match(container.querySelector("[role=status]")!.textContent!, /Updating computer access/)

  computer.busy = false
  computer.error = "Could not check access. Try again."
  await render()
  assert.equal(container.querySelector("[role=alert]")!.textContent, computer.error)
  assert.equal(button("Check access")!.disabled, false)

  computer.error = ""
  computer.state.local.permissions = "granted"
  computer.state.local.message = ""
  await render()
  assert.match(container.querySelector("[role=status]")!.textContent!, /access is ready/)
  assert.equal(button("Set up computer access"), undefined)
  assert.ok(button("Check access"))
  assert.deepEqual(streams, [])
  await act(async () => (container.querySelector("[aria-label='Close computer']") as HTMLButtonElement).click())
  assert.deepEqual(changes, [false])
})
