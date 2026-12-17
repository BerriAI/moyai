import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { buffer } from "node:stream/consumers"
import { test } from "node:test"
import { SessionSchema } from "@moyai/shared"
import pg from "pg"
import { attachmentChunks } from "./attachments.js"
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

for (const backend of ["memory", "postgres"] as const) {
  test(`${backend} claims a complete batch of draft files once, in sender order, and keeps the fork independent`, async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    if (backend === "postgres" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
    const store = backend === "postgres" ? new PostgresStore(database!) : new MemoryStore()
    const now = new Date().toISOString()
    const owner = { id: randomUUID(), teamId: randomUUID() }
    const session = SessionSchema.parse({
      id: randomUUID(), userId: owner.id, teamId: owner.teamId, title: "Files", harnessId: "codex", modelId: "test",
      blueprintId: "test", writerEpoch: 1, status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
    })
    const fork = { ...session, id: randomUUID() }
    t.after(async () => {
      try { await store.deleteSession(session.id); await store.deleteSession(fork.id) }
      finally { await store.close() }
    })
    await store.init()
    await store.createSession(session)
    await store.createSession(fork)
    const uploads = ["notes.txt", "guide.md"].map(name => ({ id: randomUUID(), name, size: name.length }))
    const failed = { ...uploads[0], size: 1024 * 1024 + 1 }
    await assert.rejects(store.uploads.save(owner, failed, attachmentChunks(Readable.from([Buffer.alloc(failed.size - 1)]), failed.size)), /Incomplete/)
    await assert.rejects(store.uploads.originalSession(session, failed.id), /unavailable/)
    for (const upload of uploads) {
      await store.uploads.save(owner, upload, attachmentChunks(Readable.from([Buffer.from(upload.name)]), upload.size))
    }
    const ids = uploads.map(file => file.id).reverse()
    const claim = (batch: string[], actor = session) => store.withSession(session.id, tx => tx.uploads.claim(actor, "run", batch))
    await assert.rejects(claim(ids, { ...session, teamId: null }), /unavailable/)
    await assert.rejects(claim(ids, { ...session, userId: "other" }), /unavailable/)
    await assert.rejects(claim([...ids, randomUUID()]), /unavailable/)
    const results = await Promise.allSettled([claim(ids), claim(ids)])
    assert.deepEqual(results.flatMap(result => result.status === "fulfilled" ? result.value : []), uploads.reverse())
    assert.equal(await store.uploads.read(session.id, ids[0], "another-run"), undefined)
    await store.uploads.copy(session.id, fork.id)
    await store.deleteSession(session.id)
    assert.equal(await store.uploads.read(session.id, ids[0]), undefined)
    const file = await store.uploads.read(fork.id, ids[0])
    assert.ok(file)
    assert.equal((await buffer(file.body)).toString(), "guide.md")
  })
}
