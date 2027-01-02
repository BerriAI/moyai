import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it, type TestContext } from "node:test"
import pg from "pg"
import { SessionSchema, type Session } from "@moyai/shared"
import { cheerStore } from "./cheers.js"
import { MemoryStore, PostgresStore, type Store } from "./store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

async function open(backend: string, t: TestContext) {
  const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 4 }) : undefined
  const store: Store = pool ? new PostgresStore(pool) : new MemoryStore()
  const made = new Set<string>()
  t.after(async () => {
    try { for (const id of made) await store.deleteSession(id) } finally { await store.close() }
  })
  await store.init()
  const session = async (): Promise<Session> => {
    const now = new Date().toISOString()
    const id = `sess-${randomUUID()}`
    made.add(id)
    return store.createSession(SessionSchema.parse({
      id, userId: `owner-${randomUUID()}`, teamId: null, title: "Chart", status: "idle", harnessId: "codex",
      blueprintId: "portable-default", modelId: "model", createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
  }
  return { store, cheers: cheerStore(store), session }
}

const tin = { userId: "tin", name: "Tin Nguyen" }
const ana = { userId: "ana", name: "Ana Ruiz" }

for (const backend of ["memory", "postgres"]) {
  const skip = backend === "postgres" && !databaseUrl && "MOYAI_TEST_DATABASE_URL not set"

  it(`${backend}: a person cheers a file once, and takes it back once`, { skip }, async t => {
    const { cheers, session } = await open(backend, t)
    const { id } = await session()
    assert.deepEqual(await cheers.sessionCheers(id), {})
    assert.deepEqual(await cheers.fileCheers(id, "a.png"), [])
    assert.equal(await cheers.setCheer(id, "a.png", tin, true), true)
    assert.equal(await cheers.setCheer(id, "a.png", { ...tin, name: "Renamed" }, true), false, "a second cheer changes nothing")
    assert.equal(await cheers.setCheer(id, "a.png", ana, true), true)
    assert.equal(await cheers.setCheer(id, "b.mp4", ana, true), true)
    // In the order they cheered, under the name each had then.
    assert.deepEqual(await cheers.fileCheers(id, "a.png"), [tin, ana])
    assert.deepEqual(await cheers.sessionCheers(id), { "a.png": [tin, ana], "b.mp4": [ana] })
    assert.equal(await cheers.setCheer(id, "a.png", tin, false), true)
    assert.equal(await cheers.setCheer(id, "a.png", tin, false), false, "nothing is left to take back")
    assert.deepEqual(await cheers.fileCheers(id, "a.png"), [ana])
    assert.equal(await cheers.setCheer(id, "b.mp4", ana, false), true)
    assert.deepEqual(await cheers.sessionCheers(id), { "a.png": [ana] })
    // Cheering again puts the person after those who stayed.
    assert.equal(await cheers.setCheer(id, "a.png", tin, true), true)
    assert.deepEqual(await cheers.fileCheers(id, "a.png"), [ana, tin])
  })

  it(`${backend}: cheers belong to one session and are deleted with it`, { skip }, async t => {
    const { store, cheers, session } = await open(backend, t)
    const [first, second] = [await session(), await session()]
    await cheers.setCheer(first.id, "a.png", tin, true)
    await cheers.setCheer(second.id, "a.png", ana, true)
    assert.deepEqual(await cheers.fileCheers(first.id, "a.png"), [tin])
    assert.equal(await store.deleteSession(first.id), true)
    assert.deepEqual(await cheers.sessionCheers(first.id), {})
    assert.deepEqual(await cheers.sessionCheers(second.id), { "a.png": [ana] })
  })

  it(`${backend}: a cheer that fails inside a session change is not kept`, { skip }, async t => {
    const { store, cheers, session } = await open(backend, t)
    const { id } = await session()
    await assert.rejects(store.withSession(id, async tx => {
      await cheerStore(tx).setCheer(id, "a.png", tin, true)
      throw new Error("stop")
    }), /stop/)
    // The in-memory store has no rollback: what it wrote before the failure stays, as for its other writes.
    assert.deepEqual(await cheers.fileCheers(id, "a.png"), backend === "postgres" ? [] : [tin])
  })
}

it("the local store file keeps cheers, and drops a deleted session's before anything reads them", async () => {
  const store = new MemoryStore()
  const before = Object.keys(store.snapshot())
  const now = new Date().toISOString()
  for (const id of ["kept", "gone"]) {
    await store.createSession(SessionSchema.parse({
      id, userId: "owner", teamId: null, title: "Chart", status: "idle", harnessId: "codex",
      blueprintId: "portable-default", modelId: "model", createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
  }
  await cheerStore(store).setCheer("kept", "a.png", tin, true)
  await cheerStore(store).setCheer("gone", "a.png", ana, true)
  assert.deepEqual(Object.keys(store.snapshot()).filter(key => !before.includes(key)), ["cheers"])
  const copy = new MemoryStore()
  copy.restore(structuredClone(store.snapshot()))
  await copy.deleteSession("gone")
  assert.deepEqual(await cheerStore(copy).sessionCheers("gone"), {})
  assert.deepEqual(await cheerStore(copy).sessionCheers("kept"), { "a.png": [tin] })
})
