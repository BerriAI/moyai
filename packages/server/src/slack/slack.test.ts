import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GatewayLogin, SignInRequired } from "../gateway/login.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { SlackMessages, type SlackContext } from "./messages.js"
import { SlackWorkspace } from "./workspace.js"

const config = loadConfig({
  MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: "https://gateway.example.test",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
})
const identity = { workspaceId: "T1", botUserId: "U1", installation: "one" }
const user = { id: "litellm-member", teamId: "team" }

function setup() {
  const store = new MemoryStore()
  const login = new GatewayLogin(config, store)
  const starts: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const now = new Date().toISOString()
  const messages = new SlackMessages(store, login, {
    async createSession(params) {
      return store.createSession(SessionSchema.parse({
        id: randomUUID(), modelId: config.defaultModel, blueprintId: "portable-default",
        createdAt: now, updatedAt: now, lastActiveAt: now, ...params,
      }))
    },
    async startTurn(params) {
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: config.defaultModel,
        harnessId: "codex", writerEpoch: 1, startedAt: now,
      })
      // A fast result can arrive before the caller subscribes. Only return this run's text.
      await store.appendEvent(params.sessionId, "unrelated", "assistant_message", { text: "other" })
      await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: "answer" })
      return { run, deduplicated: false }
    },
    subscribe: () => () => {},
  }, config.defaultModel)
  const signIn = (revision: string) => store.updateGatewayGrant(user.id, async () => login.seal(`grant:${user.id}`, {
    user, revision, expires: Date.now() + 60_000, renewAt: Date.now() + 60_000,
  }))
  return { store, login, messages, starts, signIn }
}

function event(text: string, channel = "im", sender = "U2"): SlackContext {
  return {
    sender: { id: sender }, signal: new AbortController().signal,
    conversation: { id: channel === "im" ? "dm" : "thread" },
    message: { id: randomUUID(), text, metadata: { team_id: "T1", channel_type: channel } },
    async reply() {},
  }
}

test("only a linked sender's opted-in DM can request interactive Gateway tools", async () => {
  const { messages, starts, signIn, login } = setup()
  await signIn("first")
  const send = (context: SlackContext) => messages.handle(identity, context)
  assert.match((await send(event("link", "channel")))!, /direct message/)
  const code = (await send(event("link")))!.split("`")[1]
  await assert.rejects(messages.link("another-installation", code, user.id, true))
  await messages.link(identity.installation, code, user.id, true)
  await assert.rejects(messages.link(identity.installation, code, user.id, true))
  const dm = event("hello")
  assert.equal(await send(dm), "answer")
  assert.equal(await send(dm), undefined)
  assert.equal(await send(event("follow up")), "answer")
  assert.equal(await send(event("mention", "channel")), "answer")
  assert.match((await send(event("mention", "channel", "U3")))!, /direct message/)
  assert.equal(await messages.handle({ ...identity, workspaceId: "other" }, event("another")), undefined)
  assert.deepEqual(starts.map(start => start.interactive), [true, true, false])
  assert.equal(starts[0].userId, user.id)
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  assert.notEqual(starts[0].sessionId, starts[2].sessionId)
  await signIn("replacement")
  const gateway = new LiteLLMGateway(config, login)
  await assert.rejects(gateway.runnerAccess(user.id, "run", "trace", true, starts[0].loginRevision), SignInRequired)
  assert.match((await send(event("stale")))!, /direct message/)
  const nextCode = (await send(event("link")))!.split("`")[1]
  await messages.link(identity.installation, nextCode, user.id, false)
  await send(event("no tools"))
  assert.equal(starts.at(-1)?.interactive, false)
  await send(event("unlink"))
  assert.match((await send(event("after unlink")))!, /direct message/)
  assert.equal(starts.length, 4)
})

test("encrypted settings survive restart, reject stale edits, and retire the old runtime on rotation", async () => {
  const { store, login, messages } = setup()
  const lifecycle: string[] = []
  const makeWorkspace = () => new SlackWorkspace(store, login, messages, async ({ botToken }) => {
    if (botToken === "invalid") throw new Error("invalid")
    return { ...identity, workspace: "Workspace", bot: "Moyai" }
  }, async () => ({
    onMessage() {},
    async run() { lifecycle.push("start"); await new Promise(() => {}) },
    async close() { lifecycle.push("close") },
  }))
  const workspace = makeWorkspace()
  const tokens = { botToken: "bot-secret", appToken: "app-secret" }
  const status = await workspace.change(null, tokens)
  assert.equal(status.state, "running")
  assert.doesNotMatch(JSON.stringify(status), /secret|Token/)
  const saved = await store.getGatewayGrant("slack:workspace")
  assert.ok(saved && !saved.includes(tokens.botToken) && !saved.includes(tokens.appToken))
  assert.equal(login.open("other-purpose", saved), null)
  await assert.rejects(workspace.change(null, tokens), /changed/)
  await assert.rejects(workspace.change(status.revision, { ...tokens, botToken: "invalid" }))
  assert.equal(await store.getGatewayGrant("slack:workspace"), saved)
  await workspace.close()
  const restored = makeWorkspace()
  try {
    restored.start()
    await new Promise(resolve => setImmediate(resolve))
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
