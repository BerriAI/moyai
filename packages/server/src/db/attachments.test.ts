import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { buffer } from "node:stream/consumers"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { SessionSchema } from "@moyai/shared"
import pg from "pg"
import { MemoryStore, PostgresStore } from "./store.js"

for (const backend of ["memory", "postgres"] as const) {
  test(`${backend} publishes complete attachments once per session, even with concurrent readers`, async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (backend === "postgres" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = backend === "postgres" && database ? new pg.Pool({ connectionString: database, max: 1 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const sessionId = randomUUID()
    t.after(async () => {
      try { await store.deleteSession(sessionId) }
      finally { await store.close() }
    })
    await store.init()
    const now = new Date().toISOString()
    const session = await store.createSession(SessionSchema.parse({
      id: sessionId, userId: "owner", title: "Test", harnessId: "codex", modelId: "test", blueprintId: "test",
      writerEpoch: 1, status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    const replica = pool ? new PostgresStore(pool).attachments : store.attachments
    const bytes = Buffer.alloc(1024 * 1024, 9)
    let imports = 0
    const source = {
      sessionId, reference: "file", size: bytes.length + 1, signal: new AbortController().signal,
      read: async () => { imports++; return Readable.from([bytes, Buffer.from("!")]) },
    }
    await assert.rejects(store.attachments.open({ ...source, read: async () => Readable.from([bytes]) }), /Incomplete/)
    if (pool) {
      await pool.query(`INSERT INTO session_attachments (session_id, reference, id, size, updated_at)
        VALUES ($1, $2, $3, $4, now() - interval '5 minutes')`, [sessionId, source.reference, randomUUID(), source.size])
    }
    const [a, b] = await Promise.all([store.attachments.open(source), replica.open(source)])
    assert.equal(imports, 1)
    const expected = Buffer.concat([bytes, Buffer.from("!")])
    assert.deepEqual(await buffer(a.body), expected)
    assert.deepEqual(await buffer(b.body), expected)
    await assert.rejects(replica.open({ ...source, size: 0 }), /changed/)
    await store.deleteSession(sessionId)
    await store.createSession(session)
    const next = await store.attachments.open(source)
    assert.deepEqual(await buffer(next.body), expected)
    assert.equal(imports, 2)
    const first = new AbortController()
    const shared = { ...source, reference: "cancelled" }
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const preview = store.attachments.open({
      ...shared, signal: first.signal,
      read: () => new Promise<Readable>((_, reject) => {
        first.signal.addEventListener("abort", () => reject(first.signal.reason), { once: true })
        started()
      }),
    })
    await ready
    const runner = replica.open(shared)
    first.abort()
    await assert.rejects(preview, { name: "AbortError" })
    assert.deepEqual(await buffer((await runner).body), expected)
    assert.equal(imports, 3)

    if (pool) {
      // A slow source may go longer than a heartbeat without producing a chunk.
      t.mock.timers.enable({ apis: ["setInterval"] })
      const slow = { ...source, reference: "slow", read: async () => {
        await pool.query("UPDATE session_attachments SET updated_at = now() - interval '5 minutes' WHERE session_id = $1", [sessionId])
        t.mock.timers.tick(60_000)
        const result = await pool.query("SELECT updated_at FROM session_attachments WHERE session_id = $1 AND reference = 'slow'", [sessionId])
        assert.ok(Date.now() - result.rows[0].updated_at.getTime() < 120_000)
        return source.read()
      } }
      const saved = await store.attachments.open(slow)
      assert.deepEqual(await buffer(saved.body), expected)
    }
  })
}

test("PostgreSQL keeps a draft that finished while cleanup was waiting for it", async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const pool = new pg.Pool({ connectionString: database })
  const store = new PostgresStore(pool)
  const owner = { id: randomUUID(), teamId: null }
  t.after(async () => {
    try { await pool.query("DELETE FROM web_uploads WHERE owner_id = $1", [owner.id]) }
    finally { await store.close() }
  })
  await store.init()
  await pool.query(`INSERT INTO web_uploads (id, owner_id, name, size, created_at)
    SELECT gen_random_uuid(), $1, i::text, 1, now() - i * interval '1 second' FROM generate_series(1, 24) i`, [owner.id])
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const { rows: [{ pid }] } = await client.query(`UPDATE web_uploads SET chunks = 1, created_at = now()
      WHERE owner_id = $1 AND name = '24' RETURNING pg_backend_pid() AS pid`, [owner.id])
    const next = store.attachments.draft(owner, { id: randomUUID(), name: "new.txt", size: 1 }, {
      size: 1, signal: new AbortController().signal, read: async () => Readable.from([Buffer.from("a")]),
    })
    // Wait for cleanup to rank the previous 24 drafts before publishing the oldest.
    const deadline = Date.now() + 5000
    while (!(await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount) {
      if (Date.now() >= deadline) assert.fail("Cleanup did not wait for the upload")
      await delay(10)
    }
    await client.query("COMMIT")
    await next
    assert.equal((await pool.query("SELECT 1 FROM web_uploads WHERE owner_id = $1 AND name = '24' AND chunks = 1", [owner.id])).rowCount, 1)
  } finally { client.release(true) }
})

test("PostgreSQL sends a bucket the last piece of a file only once it has passed, and takes back a file replaced while loading", async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const pool = new pg.Pool({ connectionString: database })
  const store = new PostgresStore(pool)
  t.after(() => store.close())
  await store.init()
  const sent: string[] = [], removed: string[] = []
  store.attachments.bucket = {
    put: async (id, _size, source) => {
      for await (const piece of source) sent.push(String(piece))
      await pool.query("DELETE FROM web_uploads WHERE id = $1", [id])
    },
    get: async () => assert.fail(), range: async () => assert.fail(), remove: async id => { removed.push(id) },
  }
  const draft = (id: string, pieces: () => AsyncGenerator<Buffer>) => store.attachments.draft({ id: randomUUID(), teamId: null }, { id, name: "a.md", size: 2 }, {
    size: 2, signal: new AbortController().signal, read: async () => Readable.from(pieces()),
  })
  const [replaced, refused] = [randomUUID(), randomUUID()]
  await assert.rejects(draft(replaced, async function* () { yield Buffer.from("a"); yield Buffer.from("b") }), /expired or is unavailable/)
  await assert.rejects(draft(refused, async function* () { yield Buffer.from("c"); yield Buffer.from("d"); throw new Error("refused") }), /refused/)
  assert.deepEqual([sent, removed], [["a", "b", "c"], [replaced, refused]])
})

for (const backend of ["memory", "postgres"] as const) {
  test(`${backend} keeps staged drafts out of the composer's draft cap`, async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (backend === "postgres" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const pool = backend === "postgres" && database ? new pg.Pool({ connectionString: database }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const owner = { id: randomUUID(), teamId: null }
    const sessionId = randomUUID()
    t.after(async () => {
      try {
        await store.deleteSession(sessionId)
        await pool?.query("DELETE FROM web_uploads WHERE owner_id = $1", [owner.id])
      } finally { await store.close() }
    })
    await store.init()
    const now = new Date().toISOString()
    const session = await store.createSession(SessionSchema.parse({
      id: sessionId, userId: owner.id, title: "Child", harnessId: "codex", modelId: "test", blueprintId: "test",
      writerEpoch: 1, status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    const draft = (name: string, staged?: boolean) => {
      const file = { id: randomUUID(), name, size: 1 }
      return store.attachments.draft(owner, file, {
        size: 1, signal: new AbortController().signal, read: async () => Readable.from([Buffer.from("a")]),
      }, { staged }).then(() => file.id)
    }
    const staged = [await draft("mock.html", true), await draft("spec.md", true)]
    const composer: string[] = []
    for (let i = 0; i < 24; i++) composer.push(await draft(`${i}.txt`))
    // Neither pool evicts the other: all 24 composer drafts and both staged files remain claimable.
    assert.deepEqual((await store.attachments.claim(session, staged)).map(file => file.name), ["mock.html", "spec.md"])
    assert.equal((await store.attachments.claim(session, composer)).length, 24)
    const discarded = await draft("unused.md", true)
    await store.attachments.discard(owner, discarded)
    await assert.rejects(store.attachments.claim(session, [discarded]), /unavailable/)

    // A staged write still clears expired drafts, staged or not, so a crash between staging and claim cannot leak them.
    const expired = [await draft("old.md"), await draft("old.html", true)]
    if (pool) await pool.query("UPDATE web_uploads SET created_at = now() - interval '2 days' WHERE id = ANY($1::uuid[])", [expired])
    else t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 86_400_000 })
    await draft("new.md", true)
    for (const id of expired) await assert.rejects(store.attachments.claim(session, [id]), /unavailable/)
  })
}
