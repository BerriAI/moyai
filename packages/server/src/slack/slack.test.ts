import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { RunSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GatewayLogin, SignInRequired } from "../gateway/login.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SecretBox, WorkspaceError, type WorkspaceContext, type WorkspaceSessions } from "../workspace/messages.js"
import { SlackWorkspace } from "./workspace.js"

const config = loadConfig({
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: "https://gateway.example.test",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
})
const tokens = { botToken: "bot-secret", appToken: "app-secret" }
const user = { id: "litellm-member", teamId: "team" }

async function setup() {
  const store = new MemoryStore()
  const login = new GatewayLogin(config, store)
  const sessions = new SessionOrchestrator(
    config, store, createSandboxProvider(config), createCheckpointStorage(config), new LiteLLMGateway(config, login),
  )
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const runsByOp = new Map<string, ReturnType<typeof RunSchema.parse>>()
  const now = new Date().toISOString()
  const turns: WorkspaceSessions = {
    createSession: sessions.createSession.bind(sessions),
    watchEvents: sessions.watchEvents.bind(sessions),
    async startTurn(params) {
      if (params.operationKey) {
        const existing = runsByOp.get(`${params.sessionId}:${params.operationKey}`)
        if (existing) return { run: existing, deduplicated: true }
      }
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: config.defaultModel,
        harnessId: "codex", writerEpoch: 1, startedAt: now,
      })
      if (params.operationKey) runsByOp.set(`${params.sessionId}:${params.operationKey}`, run)
      // A fast result can arrive before the caller subscribes. Only return this run's text.
      await store.appendEvent(params.sessionId, "unrelated", "assistant_message", { text: "other" })
      await store.appendEvent(params.sessionId, run.id, "status", { message: "Working" })
      if (params.prompt === "interrupt") {
        await store.appendEvent(params.sessionId, run.id, "status", { status: "interrupted" })
      } else {
        if (params.prompt === "expire-renewal") {
          await store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
            user, revision: params.loginRevision ?? "first", expires: Date.now() + 60_000, renewAt: Date.now() - 1000,
          }))
        }
        await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: "answer" })
      }
      return { run, deduplicated: false }
    },
  }
  const signIn = (revision: string) => store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
    user, revision, expires: Date.now() + 60_000, renewAt: Date.now() + 60_000,
  }))
  const lifecycle: string[] = []
  let send!: (context: WorkspaceContext) => Promise<string | undefined>
  const makeWorkspace = () => new SlackWorkspace(store, config, turns, login, async ({ botToken }) => {
    if (botToken === "invalid") throw new Error("invalid")
    return { workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }
  }, async () => ({
    onMessage(handler) { send = handler },
    async run() { lifecycle.push("start"); await new Promise(() => {}) },
    async close() { lifecycle.push("close") },
  }))
  const workspace = makeWorkspace()
  const status = await workspace.change(null, tokens)
  const { installation } = (await workspace.current())!
  const link = (code: string, allowTools: boolean) => workspace.messages.link(installation, code, user, allowTools)
  return { store, login, starts, signIn, send, link, workspace, makeWorkspace, lifecycle, status }
}

function event(text: string, channel = "im", sender = "U2"): WorkspaceContext {
  return {
    sender: { id: sender }, signal: new AbortController().signal,
    conversation: { id: channel === "im" ? "dm" : "thread" },
    message: { id: randomUUID(), text, metadata: { team_id: "T1", channel_type: channel } },
    async reply() {},
  }
}

test("only a linked sender's opted-in DM can request interactive Gateway tools", async () => {
  const { workspace, send, link, starts, signIn, login } = await setup()
  await signIn("first")
  assert.match((await send(event("link", "channel")))!, /direct message/)
  const code = (await send(event("link")))!.split("`")[1]
  await assert.rejects(workspace.messages.link("another-installation", code, user, true))
  await link(code, true)
  await assert.rejects(link(code, true))
  const dm = event("hello")
  assert.equal(await send(dm), "answer")
  assert.equal(await send(dm), undefined)
  assert.equal(await send(event("follow up")), "answer")
  assert.equal(await send(event("mention", "channel")), "answer")
  assert.match((await send(event("mention", "channel", "U3")))!, /direct message/)
  const foreign = event("another")
  foreign.message.metadata = { team_id: "other", channel_type: "im" }
  assert.equal(await send(foreign), undefined)
  assert.deepEqual(starts.map(start => start.interactive), [true, true, false])
  assert.equal(starts[0].userId, user.id)
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  assert.notEqual(starts[0].sessionId, starts[2].sessionId)
  await signIn("replacement")
  const gateway = new LiteLLMGateway(config, login)
  await assert.rejects(gateway.runnerAccess(user.id, "run", "trace", true, starts[0].loginRevision), SignInRequired)
  assert.match((await send(event("stale")))!, /direct message/)
  const nextCode = (await send(event("link")))!.split("`")[1]
  await link(nextCode, false)
  await send(event("no tools"))
  assert.equal(starts.at(-1)?.interactive, false)
  await send(event("unlink"))
  assert.match((await send(event("after unlink")))!, /direct message/)
  assert.equal(starts.length, 4)
})

test("concurrent first messages create one session and use distinct operation keys", async t => {
  const { send, link, starts, signIn, store } = await setup()
  const create = t.mock.method(store, "createSession")
  await signIn("first")
  const code = (await send(event("link")))!.split("`")[1]
  await link(code, false)
  assert.deepEqual(await Promise.all([send(event("first")), send(event("second"))]), ["answer", "answer"])
  assert.equal(create.mock.callCount(), 1)
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  assert.notEqual(starts[0].operationKey, starts[1].operationKey)
  await store.deleteSession(starts[0].sessionId)
  assert.equal(await send(event("after deletion")), "answer")
  assert.notEqual(starts[2].sessionId, starts[0].sessionId)
  assert.equal(create.mock.callCount(), 2)
})

test("a pending or abandoned relink keeps the current account and tool choice until redemption", async () => {
  const { send, link, starts, signIn } = await setup()
  await signIn("first")
  const code = async () => (await send(event("link")))!.split("`")[1]
  await link(await code(), true)
  const replaced = await code()
  const pending = await code()
  await assert.rejects(link(replaced, false), WorkspaceError)
  assert.equal(await send(event("hello")), "answer")
  assert.equal(starts[0].interactive, true)
  await link(pending, false)
  await assert.rejects(link(pending, true), WorkspaceError)
  assert.equal(await send(event("follow up")), "answer")
  assert.equal(starts[1].interactive, false)
  assert.equal(starts[1].sessionId, starts[0].sessionId)
})

test("replay of an interrupted run releases the Slack conversation for the next turn", { timeout: 2000 }, async () => {
  const { send, link, signIn } = await setup()
  await signIn("first")
  const code = (await send(event("link")))!.split("`")[1]
  await link(code, false)
  assert.match((await send(event("interrupt")))!, /interrupted/)
  assert.equal(await send(event("again")), "answer")
})

test("encrypted settings survive restart, reject stale edits, and retire the old runtime on rotation", async () => {
  const { store, login, workspace, makeWorkspace, lifecycle, status } = await setup()
  assert.equal(status.state, "running")
  assert.doesNotMatch(JSON.stringify(status), /secret|Token/)
  const saved = await store.getGatewayGrant("slack:workspace")
  assert.ok(saved && !saved.includes(tokens.botToken) && !saved.includes(tokens.appToken))
  assert.equal(new SecretBox(config.sessionSecret).open("other-purpose", saved), null)
  await assert.rejects(workspace.change(null, tokens), /changed/)
  await assert.rejects(workspace.change(status.revision, { ...tokens, botToken: "invalid" }))
  assert.equal(await store.getGatewayGrant("slack:workspace"), saved)
  await workspace.close()
  const restored = makeWorkspace()
  try {
    assert.deepEqual(await restored.status(), status)
    const rotated = await restored.change(status.revision, { ...tokens, botToken: "replacement" })
    await assert.rejects(restored.change(status.revision, null), /changed/)
    assert.equal((await restored.change(rotated.revision, null)).state, "disconnected")
    assert.equal(await store.getGatewayGrant("slack:workspace"), null)
    assert.deepEqual(lifecycle, ["start", "close", "start", "close", "start", "close"])
  } finally {
    await restored.close()
  }
})

test("Slack workspace setup, account linking and conversations work without LiteLLM sign-in", async () => {
  const devConfig = loadConfig({
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "dev",
    MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
  })
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(
    devConfig, store, createSandboxProvider(devConfig), createCheckpointStorage(devConfig), new LiteLLMGateway(devConfig),
  )
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const now = new Date().toISOString()
  const turns: WorkspaceSessions = {
    createSession: sessions.createSession.bind(sessions),
    watchEvents: sessions.watchEvents.bind(sessions),
    async startTurn(params) {
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: devConfig.defaultModel,
        harnessId: "codex", writerEpoch: 1, startedAt: now,
      })
      await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: "dev-answer" })
      return { run, deduplicated: false }
    },
  }
  let send!: (context: WorkspaceContext) => Promise<string | undefined>
  const workspace = new SlackWorkspace(store, devConfig, turns, undefined, async () => (
    { workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }
  ), async () => ({
    onMessage(handler) { send = handler },
    async run() { await new Promise(() => {}) },
    async close() {},
  }))
  try {
    const status = await workspace.change(null, tokens)
    assert.equal(status.state, "running")
    const { installation } = (await workspace.current())!
    const code = (await send(event("link")))!.split("`")[1]
    await workspace.messages.link(installation, code, { id: "user-dev", teamId: "team-default" }, true)
    assert.equal(await send(event("hello")), "dev-answer")
    assert.equal(await send(event("follow up")), "dev-answer")
    assert.equal(starts.length, 2)
    assert.equal(starts[0].userId, "user-dev")
    assert.equal(starts[0].teamId, "team-default")
    assert.equal(starts[0].interactive, false)
    assert.equal(starts[0].loginRevision, undefined)
    assert.equal(starts[0].sessionId, starts[1].sessionId)
  } finally {
    await workspace.close()
  }
})

test("completed Slack replies are delivered even if LiteLLM token renewal is due during the run", async () => {
  const { send, link, signIn, workspace } = await setup()
  try {
    await signIn("first")
    const code = (await send(event("link")))!.split("`")[1]
    await link(code, false)
    assert.equal(await send(event("expire-renewal")), "answer")
  } finally {
    await workspace.close()
  }
})

test("refuses to save Slack credentials when MOYAI_SESSION_SECRET uses the public default", async () => {
  const store = new MemoryStore()
  const weakConfig = loadConfig({
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "proxy",
    MOYAI_AUTH_PROXY_SECRET: "proxy-secret-that-is-at-least-32-characters",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
  })
  const sessions = new SessionOrchestrator(
    weakConfig, store, createSandboxProvider(weakConfig), createCheckpointStorage(weakConfig), new LiteLLMGateway(weakConfig),
  )
  const workspace = new SlackWorkspace(store, weakConfig, sessions, undefined, async () => (
    { workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }
  ))
  await assert.rejects(
    workspace.change(null, tokens),
    err => err instanceof WorkspaceError && err.statusCode === 503 && /MOYAI_SESSION_SECRET/.test(err.message),
  )
  assert.equal(await workspace.current(), null)
})

test("resumes and delivers pending Slack replies after a server restart without starting the task twice", async () => {
  const store = new MemoryStore()
  const devConfig = loadConfig({
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "dev",
    MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
  })
  const sessions = new SessionOrchestrator(
    devConfig, store, createSandboxProvider(devConfig), createCheckpointStorage(devConfig), new LiteLLMGateway(devConfig),
  )
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  let activeRun: { sessionId: string; runId: string } | undefined
  const turns: WorkspaceSessions = {
    createSession: sessions.createSession.bind(sessions),
    watchEvents: sessions.watchEvents.bind(sessions),
    async startTurn(params) {
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "running", modelId: devConfig.defaultModel,
        harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString(),
      })
      activeRun = { sessionId: params.sessionId, runId: run.id }
      return { run, deduplicated: false }
    },
  }
  const delivered: Array<{ channel: string; threadTs?: string; text: string }> = []
  let send!: (context: WorkspaceContext) => Promise<string | undefined>
  const makeWorkspace = () => new SlackWorkspace(
    store,
    devConfig,
    turns,
    undefined,
    async () => ({ workspaceId: "T1", botUserId: "U1", workspace: "Workspace", bot: "Moyai" }),
    async () => ({
      onMessage(handler) { send = handler },
      async run() { await new Promise(() => {}) },
      async close() {},
    }),
    async (_settings, target, text) => {
      delivered.push({ channel: target.channel, threadTs: target.threadTs, text })
    },
  )
  const first = makeWorkspace()
  const controller = new AbortController()
  try {
    await first.change(null, tokens)
    const { installation } = (await first.current())!
    const code = (await send(event("link")))!.split("`")[1]
    await first.messages.link(installation, code, { id: "user-dev", teamId: "team-default" }, false)
    const msg: WorkspaceContext = {
      sender: { id: "U2" },
      signal: controller.signal,
      conversation: { id: "C123:1700.001" },
      message: {
        id: randomUUID(),
        text: "run durable task",
        metadata: { team_id: "T1", channel_type: "channel", channel: "C123", ts: "1700.001" },
      },
      async reply() {},
    }
    const inFlight = send(msg)
    while (!activeRun) await new Promise(resolve => setTimeout(resolve, 5))
    controller.abort()
    assert.equal(await inFlight, undefined)
  } finally {
    await first.close()
  }

  // Worker finishes the turn while the server is down.
  await store.appendEvent(activeRun!.sessionId, activeRun!.runId, "assistant_message", { text: "recovered-answer" })

  const restarted = makeWorkspace()
  try {
    await restarted.status()
    for (let i = 0; i < 40 && delivered.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.deepEqual(delivered, [{ channel: "C123", threadTs: "1700.001", text: "recovered-answer" }])
    assert.equal(starts.length, 1)
  } finally {
    await restarted.close()
  }
})
