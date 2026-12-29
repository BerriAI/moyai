import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SecretBox } from "../workspace/messages.js"
import { slackContinuation } from "./turn-watch.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_SESSION_SECRET: "unit-test-only-secret-32-characters-long",
})
const box = new SecretBox(config.sessionSecret)
const installation = "inst-1"

async function slackTurn(
  channel: string, link: Record<string, unknown> | null, correction?: Partial<Record<string, string>>,
  opening?: Record<string, string>,
) {
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "owner", teamId: "team" })
  const linkId = randomUUID()
  const run = await store.createRun({
    initiatorUserId: "owner", initiatorSource: "slack",
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "completed",
    prompt: "Check tomorrow", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  })
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "Check tomorrow",
    source: {
      kind: "slack", channel, senderId: "U2", linkId, delivery: channel.startsWith("D") ? "dm" : "thread",
      botUserId: "U1", ts: "1700.1", ...(channel.startsWith("D") ? {} : { threadTs: "1700.1" }), ...opening,
    },
  })
  if (correction) await store.appendEvent(session.id, run.id, "user_message", {
    text: "Post to <#C5>", source: { kind: "slack", senderId: "U2", linkId, channel, threadTs: "1700.1", ...correction },
  })
  await store.updateGatewayGrant("slack:workspace", async () =>
    box.seal("slack:workspace", { installation, revision: "1", botToken: "bot-token", botUserId: "U1" }))
  if (link) {
    const key = `slack:sender:${installation}:U2`
    await store.updateGatewayGrant(key, async () => box.seal(key, { linkId, ...link }))
  }
  return { store, sessions, parent: (await store.getSession(session.id))!, parentRunId: run.id, linkId }
}

async function fixture(...args: Parameters<typeof slackTurn>) {
  const { store, parent, parentRunId } = await slackTurn(...args)
  return slackContinuation(store, box, parent, parentRunId, "Scheduled check")
}

test("a delegated continuation watches the originating Slack workspace thread", async () => {
  const { store, parent, parentRunId, linkId } = await slackTurn("C1", null, undefined, { ts: "1700.2" })
  const continuation = await slackContinuation(store, box, parent, parentRunId)
  assert.ok(continuation, "Expected a workspace continuation for a delegated task result")

  const runId = randomUUID()
  const key = `slack:turn:${runId}:watch`
  await continuation.onQueued(store, runId, 7)
  assert.deepEqual(box.open(key, await store.getGatewayGrant(key)), {
    installation, target: { channel: "C1", threadTs: "1700.1", senderId: "U2" },
    linkId, cursor: 7, nativeReply: true,
  })
})

test("a delegated continuation requires an eligible Slack parent and the same workspace bot", async () => {
  const { store, parent, parentRunId } = await slackTurn("C1", null)
  assert.equal(await slackContinuation(store, box, { ...parent, isBotChat: true }, parentRunId), undefined)
  assert.equal(await slackContinuation(store, box, { ...parent, taskKey: "task" }, parentRunId), undefined)
  assert.equal(await slackContinuation(store, box, parent), undefined)

  const mismatch = await slackTurn("C1", null, undefined, { botUserId: "U3" })
  assert.equal(await slackContinuation(mismatch.store, box, mismatch.parent, mismatch.parentRunId), undefined)
})

test("a continuation carries the owner's current tool consent for its destination", async () => {
  const owner = { account: { userId: "owner", teamId: "team" } }
  const channelToolsOn = await fixture("C1", { ...owner, allowChannelTools: true })
  assert.equal(channelToolsOn?.ownerTools, true)
  const channelToolsOff = await fixture("C1", { ...owner, allowTools: true })
  assert.equal(channelToolsOff?.ownerTools, false)
  const dmToolsOn = await fixture("D1", { ...owner, allowTools: true })
  assert.equal(dmToolsOn?.ownerTools, true)
  const dmToolsOff = await fixture("D1", { ...owner, allowChannelTools: true })
  assert.equal(dmToolsOff?.ownerTools, false)
})

test("a relinked, missing or foreign Slack profile never carries tools into a wake", async () => {
  const missing = await fixture("C1", null)
  assert.ok(missing)
  assert.equal(missing.ownerTools, false)
  const relinked = await fixture("C1", { linkId: randomUUID(), account: { userId: "owner", teamId: "team" }, allowChannelTools: true })
  assert.equal(relinked?.ownerTools, false)
  const foreign = await fixture("C1", { account: { userId: "someone-else", teamId: "team" }, allowChannelTools: true })
  assert.equal(foreign?.ownerTools, false)
  const otherTeam = await fixture("C1", { account: { userId: "owner", teamId: "other" }, allowChannelTools: true })
  assert.equal(otherTeam?.ownerTools, false)
})

test("an agent-authored opening keeps its marker through a wake until a person speaks", async () => {
  const owner = { account: { userId: "owner", teamId: "team" }, allowChannelTools: true }
  const marked = await fixture("C1", owner, undefined, { agentAuthored: "true" })
  assert.equal(marked?.message.source.agentAuthored, "true")
  // The owner's own later message speaks for them and drops the marker.
  const human = await fixture("C1", owner, { ts: "1700.2" }, { agentAuthored: "true" })
  assert.equal(human?.ownerText, "Post to <#C5>")
  assert.equal(human?.message.source.agentAuthored, undefined)
  // A later agent-authored message never gains authority.
  const chained = await fixture("C1", owner, { ts: "1700.2", agentAuthored: "true" }, { agentAuthored: "true" })
  assert.equal(chained?.message.source.agentAuthored, "true")
})

test("a correction can select recipients only for the same Slack owner and thread", async () => {
  const owner = { account: { userId: "owner", teamId: "team" }, allowChannelTools: true }
  const corrected = await fixture("C1", owner, { ts: "1700.2" })
  assert.equal(corrected?.ownerText, "Post to <#C5>")
  assert.equal(corrected?.message.source.ts, "1700.2")
  for (const change of [{ senderId: "U3" }, { channel: "C2" }, { threadTs: "1700.3" }, { linkId: "other" }]) {
    const wake = await fixture("C1", owner, change)
    assert.equal(wake?.ownerText, "Scheduled Slack task.")
  }
})

test("an authorized child result replays the owner's Slack request so chosen recipients still apply", async () => {
  const owner = { account: { userId: "owner", teamId: "team" }, allowChannelTools: true }
  const resume = async (link: Record<string, unknown>, authorized: boolean) => {
    const { store, sessions, parent, parentRunId } = await slackTurn("C1", link, { ts: "1700.2" })
    await store.appendEvent(parent.id, null, "task_result", {
      taskId: "child", status: "completed", text: "Done",
      followup: { sessionId: parent.id, parentRunId, operationKey: "delegation-result:child-run", ...(authorized && { authorized }) },
    })
    const queued = await (sessions as unknown as {
      enqueueTaskFollowup(store: MemoryStore, parent: unknown): Promise<{ run: { id: string; initiatorUserId: string | null } }>
    }).enqueueTaskFollowup(store, parent)
    const message = await store.latestUserMessage(parent.id, queued.run.id)
    return { initiator: queued.run.initiatorUserId, text: message?.text, ts: (message?.source as Record<string, string>).ts }
  }
  assert.deepEqual(await resume(owner, true), { initiator: "owner", text: "Post to <#C5>", ts: "1700.2" })
  // Without the mark or the owner's tool consent the result stays a restricted placeholder turn.
  const placeholder = { initiator: null, text: "Continue after the delegated task result.", ts: "1700.1" }
  assert.deepEqual(await resume(owner, false), placeholder)
  assert.deepEqual(await resume({ ...owner, allowChannelTools: false }, true), placeholder)
})
