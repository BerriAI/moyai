import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React, { act } from "react"
import { createServer } from "vite"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

test("a hidden Computer panel never restarts a subscription session", async t => {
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
