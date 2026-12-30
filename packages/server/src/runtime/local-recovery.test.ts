import assert from "node:assert/strict"
import { test } from "node:test"
import { ApprovalSchema, RunSchema, SessionSchema } from "@moyai/shared"
import { MemoryStore } from "../db/store.js"
import { recoverLocalSessions } from "./local-recovery.js"

const now = new Date().toISOString()
const session = (id: string) => SessionSchema.parse({ id, title: "Saved chat", userId: "owner", harnessId: "claude-code",
  blueprintId: "default", modelId: "test", status: "idle", nativeSessionId: "native-conversation", writerEpoch: 4,
  sandboxId: `local-${id}.old`, sandboxEndpoint: "http://127.0.0.1:12345", createdAt: now, updatedAt: now, lastActiveAt: now })

test("restart keeps completed chat history and native resume identity while discarding old runner addresses", async () => {
  const store = new MemoryStore()
  await store.createSession(session("completed"))
  await store.appendEvent("completed", null, "user_message", { text: "Remember this" })
  await store.appendEvent("completed", null, "assistant_message", { text: "Saved answer" })
  await recoverLocalSessions(store)
  const saved = (await store.getSession("completed"))!
  assert.equal(saved.nativeSessionId, "native-conversation")
  assert.equal(saved.writerEpoch, 5)
  assert.equal(saved.sandboxId, null)
  assert.equal(saved.sandboxEndpoint, null)
  assert.deepEqual((await store.listEvents("completed")).map(event => event.payload.text), ["Remember this", "Saved answer"])
  await recoverLocalSessions(store)
  assert.equal((await store.getSession("completed"))!.writerEpoch, 5, "recovery is idempotent")
})

test("restart interrupts unfinished turns and expires pending approvals without replaying work", async () => {
  const store = new MemoryStore()
  await store.createSession(session("interrupted"))
  await store.createRun(RunSchema.parse({ id: "run", sessionId: "interrupted", operationKey: "turn", status: "running",
    prompt: "Edit a file", harnessId: "claude-code", modelId: "test", writerEpoch: 4, startedAt: now }))
  await store.createApproval(ApprovalSchema.parse({ id: "approval", sessionId: "interrupted", runId: "run", toolName: "edit",
    summary: "Edit file", status: "pending", createdAt: now }))
  await recoverLocalSessions(store)
  assert.equal((await store.getRun("run"))!.status, "interrupted")
  assert.ok((await store.getRun("run"))!.finishedAt)
  assert.equal(await store.hasUnfinishedRun("interrupted"), false)
  assert.equal((await store.getApproval("approval"))!.status, "expired")
  assert.equal((await store.getSession("interrupted"))!.status, "idle")
  const events = await store.listEvents("interrupted")
  assert.equal(events.length, 1)
  assert.match(String(events[0]!.payload.message), /Send a message to continue/)
  await recoverLocalSessions(store)
  assert.equal((await store.listEvents("interrupted")).length, 1)
})
