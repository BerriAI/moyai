import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { MemoryStore, PostgresStore } from "./store.js"
import { Accounts, hashPassword } from "../auth/accounts.js"
import { loadConfig } from "../config.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

for (const backend of ["memory", "postgres"]) {
  it(`serializes concurrent updates to an unset setting (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const replica = pool ? new PostgresStore(pool) : store
    const key = `test-setting-${randomUUID()}`
    t.after(async () => {
      try {
        await store.putSetting(key, null)
      } finally {
        await store.close()
      }
    })
    await store.init()
    const claim = (target: typeof store, owner: string) => target.withSettingLock(key, async tx => {
      if (await tx.getSetting(key)) return false
      await tx.putSetting(key, { owner })
      return true
    })
    const claims = await Promise.all([claim(store, "first"), claim(replica, "second")])
    assert.deepEqual(claims.filter(Boolean), [true])
    assert.deepEqual((await store.getSetting(key))?.value, { owner: claims[0] ? "first" : "second" })
  })

}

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

it("links an SSO sign-in to the password account with the same email in Postgres", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const suffix = randomUUID()
  const userId = `user-${suffix}`
  const subject = `oidc-sub-${suffix}`
  const alphaId = `oidc-alpha-${suffix}`
  const betaId = `oidc-beta-${suffix}`
  t.after(async () => {
    try {
      await pool.query("DELETE FROM users WHERE id = $1", [userId])
      await pool.query("DELETE FROM gateway_grants WHERE user_id = ANY($1)", [[alphaId, betaId]])
    } finally {
      await store.close()
    }
  })
  await store.init()
  const accounts = new Accounts(loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
    MOYAI_SESSION_SECRET: ["postgres", "directory", "test", "secret", "32", "chars"].join("-"),
  }), store)
  const email = `linked-${suffix}@example.test`
  await store.createUser({
    id: userId, email, name: "Linked", role: "member", teamId: null,
    passwordHash: await hashPassword("linked password 42"), disabled: false, sessionEpoch: 0,
    grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  assert.equal((await store.findSignInAccount(email.toUpperCase()))?.id, userId)

  const identity = {
    id: alphaId, subject, email: email.toUpperCase(), name: "Linked IdP",
    role: "member" as const, teamId: "team-alpha", emailVerified: true,
  }
  await store.updateGatewayGrant(alphaId, async () => "sealed-grant")
  await accounts.recordSignIn(identity)
  const linked = await store.getUser(userId)
  assert.deepEqual(
    [linked?.role, linked?.teamId, linked?.name, linked?.email, linked?.grantIds],
    ["member", "team-alpha", "Linked", email, [subject, alphaId]])
  assert.ok(linked?.lastSignInAt)
  assert.equal((await store.findUserByGrant(subject))?.id, userId)
  assert.equal((await store.findUserByGrant(alphaId))?.id, userId)
  assert.equal(await accounts.isActive(subject), true)

  // Another sign-in from a changed IdP team updates the row and keeps grant IDs unique.
  await store.updateGatewayGrant(betaId, async () => "sealed-grant-beta")
  await accounts.recordSignIn({ ...identity, id: betaId, teamId: "team-beta" })
  const moved = await store.getUser(userId)
  assert.deepEqual([moved?.teamId, moved?.grantIds?.sort()], ["team-beta", [alphaId, betaId, subject].sort()])

  // A sign-in without a team claim keeps the password account's team instead of clearing it.
  await accounts.recordSignIn({ ...identity, id: `oidc-none-${suffix}`, teamId: null })
  assert.equal((await store.getUser(userId))?.teamId, "team-beta")

  // Disabling revokes the held grants and blocks the next SSO sign-in without adding a user.
  await accounts.updateUser(userId, { disabled: true })
  assert.deepEqual([await store.getGatewayGrant(alphaId), await store.getGatewayGrant(betaId)], [null, null])
  await assert.rejects(accounts.recordSignIn({ ...identity, id: betaId, teamId: "team-beta" }), { statusCode: 403 })
  assert.equal(await accounts.isActive(subject), false)
  assert.equal((await store.findUserByGrant(betaId))?.id, userId)
})

it("merges a duplicate SSO row created before linking into the password account in Postgres", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const suffix = randomUUID()
  const userId = `user-${suffix}`
  const subject = `oidc-sub-${suffix}`
  const alphaId = `oidc-alpha-${suffix}`
  t.after(async () => {
    try {
      await pool.query("DELETE FROM users WHERE id = ANY($1)", [[userId, subject]])
      await pool.query("DELETE FROM gateway_grants WHERE user_id = $1", [alphaId])
    } finally {
      await store.close()
    }
  })
  await store.init()
  const accounts = new Accounts(loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
    MOYAI_SESSION_SECRET: ["postgres", "directory", "test", "secret", "32", "chars"].join("-"),
  }), store)
  const email = `duplicate-${suffix}@example.test`
  // The password account plus the duplicate SSO row an earlier Moyai created for the same email.
  await store.createUser({
    id: userId, email, name: "Linked", role: "member", teamId: "team-old",
    passwordHash: await hashPassword("linked password 42"), disabled: false, sessionEpoch: 0,
    grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  await store.ensureUser({
    id: subject, email, name: "Linked IdP", role: "admin", teamId: "team-alpha",
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [`oidc-old-${suffix}`],
    createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  await store.updateGatewayGrant(alphaId, async () => "sealed-grant")
  await accounts.recordSignIn({
    id: alphaId, subject, email: email.toUpperCase(), name: "Linked IdP",
    role: "member" as const, teamId: "team-alpha", emailVerified: true,
  })

  // One row remains: the password account, holding the duplicate's role, grants and the new team.
  assert.equal(await store.getUser(subject), null)
  const merged = await store.getUser(userId)
  assert.deepEqual(
    [merged?.role, merged?.teamId, merged?.name, merged?.email, merged?.grantIds?.sort()],
    ["admin", "team-alpha", "Linked", email, [subject, alphaId, `oidc-old-${suffix}`].sort()])
  assert.ok(merged?.lastSignInAt)
  assert.deepEqual(
    [(await store.findUserByGrant(subject))?.id, (await store.findUserByGrant(`oidc-old-${suffix}`))?.id, (await store.findUserByGrant(alphaId))?.id],
    [userId, userId, userId])
})
