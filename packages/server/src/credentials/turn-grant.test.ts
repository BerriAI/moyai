import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { recoverLocalSessions } from "../runtime/local-recovery.js"
import { WorkspaceAccessRevoked } from "../workspace/messages.js"
import { CredentialBroker } from "./broker.js"
import type { TurnActor, WorkspaceTools } from "./slack.js"

// Made-up values, long enough to pass the length rule.
const vaultToken = "vault-token-0123456789"
const rotatedToken = "vault-token-rotated-9876543210"
const savedToken = "saved-by-alice-0123456789"
const actor: TurnActor = { userId: "alice", teamId: null, interactive: true }
const source = { kind: "slack", channel: "C1" }

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

async function fixture(tools?: WorkspaceTools, sessionSecret = randomBytes(32).toString("base64url"), store: Store = new MemoryStore()) {
  const config = loadConfig({ MOYAI_SESSION_SECRET: sessionSecret })
  const broker = () => new CredentialBroker(config, store, {} as never, {} as never, tools)
  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "thread", userId: "alice", title: "Thread", harnessId: "codex", modelId: "model", blueprintId: "portable",
    sandboxId: "sandbox", writerEpoch: 1, status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, id: "run", sessionId: session.id, operationKey: "run", initiatorUserId: "alice", initiatorSource: "slack", startedAt: now, prompt: "work",
  }))
  const saved = async () => (await store.listGatewayGrants("turn-secrets:")).map(grant => grant.key)
  return { store, broker, session, run, saved }
}

test("the Slack workspace grant comes through the credential hook point unchanged", async () => {
  const grant = { slackToken: "xoxb-made-up-0123456789", slackScope: "wake" as const, slackOrigin: true, instructions: "Reply in the thread." }
  const asked: unknown[] = []
  const { broker, session, run, saved } = await fixture(async (...args) => {
    asked.push(args)
    return grant
  })
  const credentials = broker()
  const redactions: string[] = []
  assert.equal(await credentials.forTurn(session, run, actor, source, redactions), grant)
  assert.deepEqual(asked, [[session, run, actor, source]])
  assert.deepEqual(redactions, [grant.slackToken])
  // Nothing is saved for a turn no other hook granted a secret.
  assert.deepEqual(await saved(), [])
  assert.equal(await broker().forTurn(session, run, actor, source, []), grant)
  assert.equal(asked.length, 2)
})

test("a revoked Slack link still fails the turn with its own error class", async () => {
  const revoked = new WorkspaceAccessRevoked()
  const { broker, session, run } = await fixture(async () => { throw revoked })
  await assert.rejects(broker().forTurn(session, run, actor, source, []), error => error === revoked)
})

test("a hook's secret reaches the runner as a personal secret and stays redacted after a restart", async () => {
  const { store, broker, session, run, saved } = await fixture()
  const credentials = broker()
  let value = vaultToken
  const remove = credentials.hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: value, EXAMPLE: "hook-example-0123456789" } }))
  await credentials.personalSecrets.change("alice", "EXAMPLE", savedToken)
  const redactions: string[] = []
  const grant = await credentials.forTurn(session, run, actor, source, redactions)
  assert.deepEqual(grant, { instructions: "", secrets: { VAULT_TOKEN: vaultToken, EXAMPLE: "hook-example-0123456789" } })
  assert.deepEqual(redactions, [vaultToken, "hook-example-0123456789"])

  const bundle = await credentials.turnBundle(session, run, "codex", { promptPrefix: "", workspaceFiles: {}, env: {}, repositories: [] } as never,
    { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" }, grant, undefined)
  // The runner drops stream chunks and redacts its own output for personal secrets. A secret the person saved wins the name.
  assert.deepEqual(bundle.credentials.personalSecrets, { VAULT_TOKEN: vaultToken, EXAMPLE: savedToken })
  for (const secret of [vaultToken, "hook-example-0123456789", savedToken]) assert.ok(bundle.redactions.includes(secret))

  // What is saved is sealed: the value is not in the stored row.
  assert.deepEqual(await saved(), ["turn-secrets:run"])
  assert.ok(!(await store.getGatewayGrant("turn-secrets:run"))!.includes(vaultToken))
  // A rebuilt request asks again. Both answers stay redacted for a worker that picks the turn up later.
  value = rotatedToken
  await credentials.forTurn(session, run, actor, source, [])
  const resumed = await broker().submittedSecrets(run)
  for (const secret of [vaultToken, rotatedToken, "hook-example-0123456789", savedToken]) assert.ok(resumed.includes(secret))

  // The saved values are dropped at the turn's end even when the hook was removed while it ran.
  remove()
  credentials.turnEnded(store, run)
  for (let i = 0; i < 100 && (await saved()).length; i++) await delay(5)
  assert.deepEqual(await saved(), [])
  assert.deepEqual(await broker().submittedSecrets(run), [savedToken])
})

test("a hook's secret is refused when it cannot be sealed for a restart", async () => {
  const { broker, session, run, saved } = await fixture(undefined, "short")
  const credentials = broker()
  credentials.hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: vaultToken } }))
  const redactions: string[] = []
  await assert.rejects(credentials.forTurn(session, run, actor, source, redactions), /MOYAI_SESSION_SECRET/)
  assert.deepEqual(redactions, [vaultToken])
  assert.deepEqual(await saved(), [])
})

test("a run that a restart ends drops its sealed hook secrets, locally and in Postgres", async t => {
  const sealed = async (store?: Store) => {
    const made = await fixture(undefined, undefined, store)
    const credentials = made.broker()
    credentials.hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: vaultToken } }))
    await credentials.forTurn(made.session, made.run, actor, source, [])
    assert.deepEqual(await made.saved(), ["turn-secrets:run"])
    return made
  }
  const local = await sealed()
  await recoverLocalSessions(local.store)
  assert.equal((await local.store.getRun("run"))?.status, "interrupted")
  assert.deepEqual(await local.saved(), [])

  if (!databaseUrl) return t.diagnostic("Postgres part skipped: MOYAI_TEST_DATABASE_URL is not set")
  const database = `moyai_turn_grant_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  await admin.query(`CREATE DATABASE "${database}"`)
  const url = new URL(databaseUrl)
  if (url.protocol === "socket:") url.searchParams.set("db", database)
  else url.pathname = `/${database}`
  const pool = new pg.Pool({ connectionString: url.toString() })
  const store = new PostgresStore(pool)
  t.after(async () => {
    await store.close().catch(() => {})
    await admin.query(`DROP DATABASE "${database}"`).catch(() => {})
    await admin.end()
  })
  await store.init()
  const remote = await sealed(store)
  await pool.query("UPDATE sessions SET updated_at = now() - interval '3 minutes'")
  await store.recoverAbandonedRuns()
  assert.equal((await store.getRun("run"))?.status, "failed")
  assert.deepEqual(await remote.saved(), [])
})

test("a worker that resumes a turn with no such hook registered still holds back stream chunks and drops the sealed row", async () => {
  const { store, broker, session, run, saved } = await fixture()
  const first = broker()
  first.hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: vaultToken } }))
  await first.forTurn(session, run, actor, source, [])

  const next = broker()
  assert.equal(next.hooks.external, false)
  assert.deepEqual(await next.submittedSecrets(run), [vaultToken])
  // The request is rebuilt and no hook grants anything this time.
  const bundle = await next.turnBundle(session, run, "codex", { promptPrefix: "", workspaceFiles: {}, env: {}, repositories: [] } as never,
    { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" }, await next.forTurn(session, run, actor, source, []), undefined)
  assert.deepEqual(bundle.credentials.personalSecrets, {})
  assert.equal(bundle.hasPersonalSecrets, true)
  // A later resume of the same turn starts with chunks held back as well.
  const later = broker()
  assert.equal(later.holdsSealed(run), false)
  await later.submittedSecrets(run)
  assert.equal(later.holdsSealed(run), true)
  // A worker that never read the row, and has no such hook, still drops it when the turn ends.
  broker().turnEnded(store, run)
  for (let i = 0; i < 100 && (await saved()).length; i++) await delay(5)
  assert.deepEqual(await saved(), [])
  // A turn with no secret of any kind streams as before.
  assert.equal((await broker().turnBundle(session, run, "codex", { promptPrefix: "", workspaceFiles: {}, env: {}, repositories: [] } as never,
    { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" }, undefined, undefined)).hasPersonalSecrets, false)
})

test("a turn that ends while its hook secret is still being saved leaves no sealed row", async () => {
  const { store, broker, session, run, saved } = await fixture()
  const credentials = broker()
  credentials.hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: vaultToken } }))
  // Hold the save open after it has seen the run unfinished, the way a slow transaction would.
  const update = store.updateGatewayGrant.bind(store)
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  let saves = 0
  store.updateGatewayGrant = (key, change) => update(key, async (raw, tx) => {
    const next = await change(raw, tx)
    if (saves++ === 0) await held
    return next
  })
  const sealing = credentials.forTurn(session, run, actor, source, [])
  for (let i = 0; i < 100 && !saves; i++) await delay(1)
  await store.updateRun(run.id, { status: "failed", finishedAt: new Date().toISOString() })
  credentials.turnEnded(store, run)
  release()
  await sealing
  for (let i = 0; i < 100 && (await saved()).length; i++) await delay(5)
  assert.deepEqual(await saved(), [])
})
