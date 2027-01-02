import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { RunSchema, type Session } from "@moyai/shared"
import { injectAsUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// A database of its own, so the list holds only this test's sessions. Drop it once the server has closed.
async function isolatedPool() {
  const database = `moyai_session_faces_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 })
  await admin.query(`CREATE DATABASE "${database}"`)
  const url = new URL(databaseUrl!)
  url.pathname = `/${database}`
  const drop = async () => {
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const open = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 LIMIT 1", [database])
        if (!open.rowCount) break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`)
    } finally {
      await admin.end()
    }
  }
  return { pool: new pg.Pool({ connectionString: url.toString(), max: 8 }), drop }
}

for (const backend of ["memory", "postgres"]) it(`a session names the teammates who joined it, for its owner only (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
  const database = backend === "postgres" ? await isolatedPool() : undefined
  const store = database ? new PostgresStore(database.pool) : new MemoryStore()
  const { app, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store, sandboxes: new WarmEndpointPoolProvider([]),
  })
  const made: string[] = []
  t.after(async () => {
    try {
      for (const id of made) await store.deleteSession(id).catch(() => {})
      await close()
    } finally {
      await database?.drop()
    }
  })
  const session = async (patch: Partial<Session> & { userId?: string } = {}) => {
    const { userId = "user-dev", ...rest } = patch
    const created = await orchestrator.createSession({ userId, title: "Launch" })
    made.push(created.id)
    return Object.keys(rest).length ? (await store.updateSession(created.id, rest))! : created
  }
  const now = new Date().toISOString()
  const person = (id: string, name: string, email = `${id}@example.test`, grantIds: string[] = []) => store.createUser({
    id, name, email, role: "member", teamId: null, passwordHash: null, disabled: false, sessionEpoch: 0, grantIds, createdAt: now, lastSignInAt: null })
  const speaks = (sessionId: string, initiatorUserId: string, initiatorSource: "web" | "slack" | "automation" = "slack") =>
    store.createRun(RunSchema.parse({ id: randomUUID(), sessionId, operationKey: randomUUID(), status: "completed", prompt: "p",
      harnessId: "codex", modelId: "m", writerEpoch: 0, initiatorUserId, initiatorSource, startedAt: now, finishedAt: now }))
  await person("zed", "Zed Young", undefined, ["zed-sso"])
  await person("ana", "Ana Lee")
  await person("nameless", "", "noname@example.test")
  await person("robot", "Robot")
  // One person with two sign-in ids, and the owner's own second id.
  await person("user-dev", "Moyai Developer", "dev@moyai.local", ["dev-sso"])

  const joined = await session()
  const alone = await session()
  const secret = await session({ incognito: true })
  const theirs = await session({ userId: "ana" })
  await speaks(joined.id, "zed")
  await speaks(joined.id, "user-dev", "web")
  await speaks(joined.id, "zed-sso")
  await speaks(joined.id, "dev-sso")
  await speaks(joined.id, "robot", "automation")
  await store.pinSession(joined.id, "ana", false)
  await store.pinSession(joined.id, "nameless", true)
  // Someone the directory has never heard of has no name to show.
  await store.pinSession(joined.id, "stranger", true)
  await speaks(secret.id, "zed")
  // The viewer joined someone else's session, which a second teammate joined too.
  await speaks(theirs.id, "user-dev")
  await speaks(theirs.id, "zed")

  type Row = { id: string; joinedBy?: string[] }
  const list = async (query = "", headers = {}) =>
    (await app.inject({ method: "GET", url: `/api/sessions${query}`, headers })).json().sessions as Row[]
  const faces = (rows: Row[], id: string) => rows.find(row => row.id === id)?.joinedBy
  const detail = async (id: string, headers = {}) => (await app.inject({ method: "GET", url: `/api/sessions/${id}`, headers })).json().session as Row

  // When the owner cannot be looked up, their own second sign-in id is never drawn as a teammate: nobody is.
  // Asked first, before the server has learned who anyone is.
  const lookup = store.getUser.bind(store)
  store.getUser = async id => { if (id === "user-dev") throw new Error("down"); return lookup(id) }
  try {
    assert.equal((await detail(joined.id)).joinedBy, undefined)
  } finally {
    store.getUser = lookup
  }
  assert.deepEqual((await detail(joined.id)).joinedBy, ["Ana Lee", "noname@example.test", "Zed Young"])

  const rows = await list()
  assert.deepEqual(faces(rows, joined.id), ["Ana Lee", "noname@example.test", "Zed Young"])
  assert.equal(faces(rows, alone.id), undefined)
  assert.equal(faces(rows, secret.id), undefined, "an incognito session names nobody")
  assert.deepEqual(faces(await list(`?ids=${joined.id},${secret.id}`), joined.id), ["Ana Lee", "noname@example.test", "Zed Young"])

  assert.deepEqual((await detail(joined.id)).joinedBy, ["Ana Lee", "noname@example.test", "Zed Young"])
  assert.equal((await detail(alone.id)).joinedBy, undefined)
  assert.equal((await detail(secret.id)).joinedBy, undefined)

  // An agent acting as the owner reads the same sessions without the names.
  await injectAsUser({ id: "user-dev", email: "dev@moyai.local", name: "Moyai Developer", role: "admin", teamId: "team-default" }, async acting => {
    assert.ok((await list("", acting)).some(row => row.id === joined.id))
    assert.equal(faces(await list("", acting), joined.id), undefined)
    assert.equal(faces(await list(`?ids=${joined.id}`, acting), joined.id), undefined)
    assert.equal((await detail(joined.id, acting)).joinedBy, undefined)
  })

  // When who joined cannot be read, the session is still listed and opened, with no faces and no error.
  const read = store.sessionGuests.bind(store)
  store.sessionGuests = async () => { throw new Error("down") }
  try {
    const listed = await list()
    assert.ok(listed.some(row => row.id === joined.id))
    assert.equal(faces(listed, joined.id), undefined)
    assert.equal((await detail(joined.id)).joinedBy, undefined)
  } finally {
    store.sessionGuests = read
  }

  // The names are computed, never stored: a client cannot set them.
  const forged = await app.inject({ method: "PATCH", url: `/api/sessions/${alone.id}`, payload: { joinedBy: ["Mallory"] } })
  assert.equal(forged.statusCode, 400)
  const created = await app.inject({ method: "POST", url: "/api/sessions", payload: { title: "Forged", joinedBy: ["Mallory"] } })
  if (created.statusCode < 300) made.push(created.json().session.id)
  assert.ok((await list()).every(row => !row.joinedBy?.includes("Mallory")))
  assert.equal((await store.getSession(joined.id))?.joinedBy, undefined)
})
