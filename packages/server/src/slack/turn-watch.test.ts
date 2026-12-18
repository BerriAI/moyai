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

async function fixture(channel: string, link: Record<string, unknown> | null) {
  const store = new MemoryStore()
  const sessions = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "owner", teamId: "team" })
  const linkId = randomUUID()
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "completed",
    prompt: "Check tomorrow", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  })
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "Check tomorrow",
    source: {
      kind: "slack", channel, senderId: "U2", linkId, delivery: channel.startsWith("D") ? "dm" : "thread",
      botUserId: "U1", ts: "1700.1", ...(channel.startsWith("D") ? {} : { threadTs: "1700.1" }),
    },
  })
  await store.updateGatewayGrant("slack:workspace", async () =>
    box.seal("slack:workspace", { installation, revision: "1", botToken: "bot-token", botUserId: "U1" }))
  if (link) {
    const key = `slack:sender:${installation}:U2`
    await store.updateGatewayGrant(key, async () => box.seal(key, { linkId, ...link }))
  }
  return slackContinuation(store, box, (await store.getSession(session.id))!, run.id, "Scheduled check")
}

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
