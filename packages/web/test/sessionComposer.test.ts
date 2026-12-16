import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React, { act } from "react"
import { createServer } from "vite"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

test("the new-session composer holds a typed draft until models finish loading", async t => {
  const { window } = new JSDOM('<div id="root"></div>')
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
  cleanup.push(() => server.close())
  const { SessionView } = await server.ssrLoadModule("/components/SessionView.tsx") as typeof import("../src/components/SessionView")
  const { createSessionTimeline } = await server.ssrLoadModule("/components/sessionTimeline.ts") as typeof import("../src/components/sessionTimeline")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(() => root.unmount()))
  const submit = t.mock.fn(async (_prompt: string) => {})
  const noop = () => {}
  const render = (modelsLoading: boolean) => act(() => root.render(React.createElement(SessionView, {
    session: null, sessions: [], timeline: createSessionTimeline().snapshot(), approvals: [], harnesses: [],
    models: modelsLoading ? [] : [{ id: "test-model", provider: "test" }], modelsLoading,
    selectedHarness: "", selectedModel: "test-model", mentionsEnabled: false,
    onSelectSession: noop, onViewBots: noop, onSkillInserted: noop, onManageRepositories: noop,
    onChangeHarness: noop, onChangeModel: noop, onSubmitPrompt: submit,
    onInterrupt: async () => {}, onCheckpoint: async () => {}, onSwitchHarness: async () => {},
    onDecideApproval: async () => {},
  })))
  const form = () => container.querySelector("form.composer")!
  const send = () => form().querySelector<HTMLButtonElement>('button[type="submit"]')!
  await render(true)
  const input = form().querySelector("textarea")!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Keep this draft")
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  assert.equal(send().disabled, true)
  await act(async () => { form().dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })) })
  assert.equal(submit.mock.callCount(), 0)
  assert.equal(input.value, "Keep this draft")
  await render(false)
  assert.equal(send().disabled, false)
  await act(async () => { send().click() })
  assert.equal(submit.mock.callCount(), 1)
  assert.equal(submit.mock.calls[0].arguments[0], "Keep this draft")
  assert.equal(input.value, "")
})
