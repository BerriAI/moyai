import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import { BotSchema, SessionSchema, type Session, type HarnessEntry } from "@moyai/shared"
import React, { act } from "react"
import { createServer } from "vite"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

async function sessionView(t: TestContext) {
  const { window } = new JSDOM('<div id="root"></div>')
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = { window, document: window.document, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true }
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
  const submit = t.mock.fn(async (_prompt: string) => {})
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

test("!model and !agent follow the dropdowns' rules in bot chats and running sessions", async t => {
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
  const session = (over: Partial<Session>): Session => ({
    id: "s1", title: "Helper", userId: "u1", teamId: null, folderId: null, parentSessionId: null,
    linkedFromSessionId: null, botId: null, harnessId: "claude", blueprintId: "b1", modelId: "test-model",
    runtimeProfile: "portable", status: "idle", nativeSessionId: null, sandboxId: null, sandboxEndpoint: null,
    writerEpoch: 0, latestCheckpointKey: null, latestEventSeq: 0,
    lastActiveAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  })
  const claude: HarnessEntry = {
    id: "claude", slug: "claude", name: "Claude Code", version: "1", adapterType: "acp",
    command: "claude", args: [], nativeStatePaths: [], certified: true, description: "",
    capabilities: {
      acpVersion: "1", supportsLoadSession: true, supportsResume: true, supportsInterrupt: true,
      supportsPermissions: true, supportsStreaming: true, supportsComputerUse: false,
    },
  }
  const render = (current: Session, harnesses: HarnessEntry[] = []) => act(() => root.render(React.createElement(SessionView, {
    session: current, queuesFollowUps: false, sessions: [], timeline: createSessionTimeline().snapshot(), approvals: [],
    harnesses, models: [{ id: "test-model", provider: "test" }], modelsLoading: false,
    selectedHarness: "claude", selectedModel: "test-model", mentionsEnabled: false,
    onSelectSession: noop, onViewBots: noop, onSkillInserted: noop, onManageRepositories: noop,
    onChangeHarness: noop, onChangeModel: noop, onSubmitPrompt: submit,
    onInterrupt: async () => {}, onCheckpoint: async () => {}, onSwitchHarness: async () => {},
    onDecideApproval: async () => {},
  })))
  const form = () => container.querySelector("form.composer")!
  const sendPrompt = async (text: string) => {
    const input = form().querySelector("textarea")!
    await act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text)
      input.dispatchEvent(new window.Event("input", { bubbles: true }))
    })
    await act(async () => { form().dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })) })
  }
  const notice = () => container.querySelector('[role="alert"]')?.textContent ?? ""

  // A bot chat always runs the bot's configured agent and model.
  await render(session({ isBotChat: true, botId: "bot1" }))
  await sendPrompt("!model test-model")
  assert.equal(submit.mock.callCount(), 0)
  assert.match(notice(), /bot chat/)
  await sendPrompt("!agent codex")
  assert.equal(submit.mock.callCount(), 0)
  assert.match(notice(), /bot chat/)
  await sendPrompt("!help")
  assert.equal(submit.mock.callCount(), 1)

  // While a turn runs, agent switches are refused like the disabled dropdown;
  // model changes, the bare info form, and the current agent (no switch — it
  // only sets the model, like !model) stay available.
  submit.mock.resetCalls()
  await render(session({ status: "running" }), [claude])
  await sendPrompt("!agent codex")
  assert.equal(submit.mock.callCount(), 0)
  assert.match(notice(), /running task/)
  await sendPrompt("!agent")
  await sendPrompt("!model test-model")
  await sendPrompt("!agent Claude Code test-model")
  await sendPrompt("/help")
  await sendPrompt("ordinary follow-up")
  assert.equal(submit.mock.callCount(), 4)

  // Idle non-bot sessions take both commands.
  submit.mock.resetCalls()
  await render(session({}))
  await sendPrompt("!agent Custom ACP Harness")
  assert.equal(submit.mock.callCount(), 0)
  assert.match(notice(), /agent list is unavailable/)
  await render(session({}), [claude])
  await sendPrompt("!agent codex")
  assert.equal(submit.mock.callCount(), 1)
  assert.equal(submit.mock.calls[0].arguments[0], "!agent codex")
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
