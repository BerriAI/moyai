import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import { ATTACHMENT_PROMPT, BotSchema, SessionSchema, type Session } from "@moyai/shared"
import React, { act } from "react"
import { createServer } from "vite"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

async function sessionView(t: TestContext) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = { window, document: window.document, Event: window.Event, XMLHttpRequest: window.XMLHttpRequest, IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
  cleanup.push(() => server.close())
  const { SessionView } = await server.ssrLoadModule("/components/SessionView.tsx") as typeof import("../src/components/SessionView")
  const { createSessionTimeline } = await server.ssrLoadModule("/components/sessionTimeline.ts") as typeof import("../src/components/sessionTimeline")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(() => root.unmount()))
  const submit = t.mock.fn<React.ComponentProps<typeof SessionView>["onSubmitPrompt"]>(async () => {})
  const noop = () => {}
  const render = (modelsLoading: boolean, session: Session | null = null) => act(() => root.render(React.createElement(SessionView, {
    session, sessions: [], timeline: createSessionTimeline().snapshot(), approvals: [], harnesses: [],
    models: modelsLoading ? [] : [{ id: "test-model", provider: "test" }], modelsLoading,
    selectedHarness: "", selectedModel: "test-model", mentionsEnabled: false,
    onSelectSession: noop, onViewBots: noop, onSkillInserted: noop, onManageRepositories: noop,
    onChangeHarness: noop, onChangeModel: noop, onSubmitPrompt: submit,
    onInterrupt: async () => {}, onCheckpoint: async () => {}, onSwitchHarness: async () => {},
    onDecideApproval: async () => {},
  })))
  const form = () => container.querySelector("form.composer")!
  return { window, container, form, render, submit }
}

test("files stay local until Send and a retry uploads only the failed file", async t => {
  const fetched = t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const { window, form, render, submit } = await sessionView(t)
  const requests: XMLHttpRequest[] = []
  t.mock.method(window.XMLHttpRequest.prototype, "send", function (this: XMLHttpRequest) { requests.push(this) })
  const finish = (index: number, name?: string) => act(async () => {
    const request = requests[index]
    Object.defineProperties(request, {
      status: { value: name ? 201 : 500 },
      response: { value: name ? { id: name, name, size: 1 } : { error: "Upload failed" } },
    })
    request.dispatchEvent(new window.Event("loadend"))
  })
  await render(false)
  const picker = form().querySelector<HTMLInputElement>('input[type="file"]')!
  const send = form().querySelector<HTMLButtonElement>('button[type="submit"]')!
  const files = ["a.txt", "b.txt"].map(name => new window.File(["a"], name))
  Object.defineProperty(picker, "files", { value: files })
  await act(async () => { picker.dispatchEvent(new window.Event("change", { bubbles: true })) })
  assert.equal(form().querySelectorAll(".draft-file").length, 2)
  assert.equal(requests.length, 0)
  await act(async () => send.click())
  assert.equal(requests.length, 2)
  assert.equal(send.disabled, true)
  await finish(1, "b.txt")
  assert.equal(submit.mock.callCount(), 0)
  await finish(0)
  assert.equal(submit.mock.callCount(), 0)
  assert.equal(send.disabled, false)
  await act(async () => send.click())
  assert.equal(requests.length, 3)
  await finish(2, "a.txt")
  assert.equal(submit.mock.callCount(), 1)
  const [text, , batch] = submit.mock.calls[0].arguments
  assert.equal(text, ATTACHMENT_PROMPT)
  assert.deepEqual(batch?.uploadIds, ["a.txt", "b.txt"])
  assert.equal(form().querySelectorAll(".draft-file").length, 0)
  // A file removed before its finished upload is drawn is not sent, and its copy on the server is discarded.
  await act(async () => { picker.dispatchEvent(new window.Event("change", { bubbles: true })) })
  await act(async () => send.click())
  await act(async () => { await finish(3, "a.txt"); form().querySelector<HTMLButtonElement>('[aria-label="Stop uploading a.txt"]')!.click() })
  await finish(4, "b.txt")
  assert.equal(submit.mock.callCount(), 1)
  assert.ok(fetched.mock.calls.some(call => String(call.arguments[0]).endsWith("/api/uploads/a.txt")))
})

test("the new-session composer holds a typed draft until models finish loading", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const { window, form, render, submit } = await sessionView(t)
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

function botChat() {
  const now = new Date().toISOString()
  const bot = BotSchema.parse({ id: "scout", name: "Scout", ownerId: "alex", createdAt: now, updatedAt: now })
  const chat = (userId: string) => SessionSchema.parse({
    id: userId, userId, botId: bot.id, title: bot.name, isBotChat: true, harnessId: bot.harnessId,
    modelId: bot.modelId, blueprintId: bot.blueprintId, createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  return { bot, chat }
}

test("a failed bot lookup offers a retry that restores setup without losing the draft", async t => {
  const { bot, chat } = botChat()
  let attempts = 0
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path !== "/api/bots") return Response.json({ available: false })
    if (++attempts === 1) throw new Error("Connection interrupted")
    return Response.json({ bots: [bot] })
  })
  const { window, container, form, render } = await sessionView(t)
  await render(false, chat(bot.ownerId))
  const retry = container.querySelector<HTMLButtonElement>('.bot-welcome [role="alert"] button')
  assert.equal(retry?.textContent, "Retry")
  assert.equal(container.querySelector(".bot-specialties"), null)
  const input = form().querySelector("textarea")!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Keep my draft")
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await act(async () => retry!.click())
  assert.equal(attempts, 2)
  assert.equal(container.querySelector('.bot-welcome [role="alert"]'), null)
  assert.match(container.textContent, /What should I specialize in/)
  assert.equal(form().querySelector("textarea")!.value, "Keep my draft")
})

test("only the owner can turn a welcome choice into instructions, without submitting a chat message", async t => {
  const { bot, chat } = botChat()
  const patches: Partial<typeof bot>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body))
      patches.push(patch)
      return Response.json({ bot: { ...bot, ...patch } })
    }
    return Response.json({ available: false })
  })
  const { window, container, render, submit } = await sessionView(t)
  await render(false, chat("sam"))
  assert.match(container.textContent, /Hi, I’m Scout/)
  assert.equal(container.querySelector(".bot-welcome button"), null)
  await render(false, chat("alex"))
  const review = [...container.querySelectorAll(".bot-welcome button")].find(b => b.textContent.includes("Review pull requests"))
  await act(async () => (review as HTMLButtonElement).click())
  const scope = container.querySelector<HTMLInputElement>(".bot-setup input")!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(scope, "Payments")
    scope.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  assert.equal(patches.length, 0)
  await act(async () => container.querySelector<HTMLButtonElement>(".bot-setup button[type=submit]")!.click())
  assert.equal(patches.length, 1)
  assert.match(patches[0].systemPrompt!, /Review changes.*Payments/s)
  assert.equal(submit.mock.callCount(), 0)
  assert.match(container.textContent, /Which pull request should I review first/)
})
