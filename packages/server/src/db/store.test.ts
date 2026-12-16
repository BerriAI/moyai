import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { PostgresStore } from "./store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

it("upserts session pull requests, preserving same-head claims and clearing them on a new head", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const repository = `Example/upsert-${randomUUID()}`
  t.after(async () => {
    try {
      await pool.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository.toLowerCase()])
    } finally {
      await store.close()
    }
  })
  await store.init()
  const headSha = "a".repeat(40)
  const base = {
    repository, prNumber: 19, sessionId: "sess-upsert", branch: "feature/docs", headSha,
    greptileCleanSha: null, bugbotCleanSha: null, greptileTriggeredSha: null, bugbotTriggeredSha: null,
    pendingPrompt: null, pendingOperationKey: null,
    status: "open" as const,
  }
  const inserted = await store.upsertSessionPullRequest(base)
  assert.equal(inserted.repository, repository.toLowerCase())
  assert.equal(inserted.headSha, headSha)
  assert.equal(await store.compareAndSetPullRequestTrigger(repository, base.prNumber, headSha, "greptile", null, headSha), true)
  assert.ok(await store.markPullRequestReviewerClean(repository, base.prNumber, headSha, "greptile"))
  // A stale re-upsert for the same head keeps the claim and verdict that landed since the read.
  const preserved = await store.upsertSessionPullRequest(base)
  assert.equal(preserved.greptileTriggeredSha, headSha)
  assert.equal(preserved.greptileCleanSha, headSha)
  assert.equal(preserved.status, "open")
  // A new head commit replaces them.
  const nextSha = "b".repeat(40)
  const replaced = await store.upsertSessionPullRequest({ ...base, headSha: nextSha })
  assert.equal(replaced.headSha, nextSha)
  assert.equal(replaced.greptileTriggeredSha, null)
  assert.equal(replaced.greptileCleanSha, null)
  // Queued wakes list for the restart sweep and clear only while still the queued one.
  await store.updateSessionPullRequest(repository, base.prNumber, { pendingPrompt: "queued wake", pendingOperationKey: "op-newer" })
  assert.ok((await store.listPendingPullRequestWakes()).some(row => row.repository === repository.toLowerCase()))
  await store.clearPendingPullRequestWake(repository, base.prNumber, "op-older")
  assert.equal((await store.getSessionPullRequest(repository, base.prNumber))?.pendingOperationKey, "op-newer")
  await store.clearPendingPullRequestWake(repository, base.prNumber, "op-newer")
  assert.equal((await store.getSessionPullRequest(repository, base.prNumber))?.pendingPrompt, null)
})
