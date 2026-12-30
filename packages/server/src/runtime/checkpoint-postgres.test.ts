import { describe, it, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { request } from "node:http"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import Fastify from "fastify"
import pg from "pg"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { CheckpointArchiveGone, PostgresStore } from "../db/store.js"
import { checkpointBackend, createCheckpointStorage } from "./storage.js"
import { checkpointMigrationErrorMessage, migrateLocalCheckpoints } from "./checkpoint-migrate-local.js"
import { PostgresCheckpointStore, registerPostgresCheckpointRelay, validCheckpointKey, CHECKPOINT_TRANSFER_TIMEOUT_MS } from "./checkpoint-postgres.js"
import { CHECKPOINT_URL_TTL_MS, signCheckpointUrl } from "./checkpoint-auth.js"
import {
  CHECKPOINT_RECOVERY_MARGIN_MS, CHECKPOINT_RUNNER_BUDGET_MS, checkpointAbandonedAfterMs, checkpointRunnerBudgetMs,
} from "./checkpoint-policy.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const baseUrl = "https://moyai.example.test"
const relativeUrl = (url: string) => { const parsed = new URL(url, baseUrl); return parsed.pathname + parsed.search }
const newKey = () => `checkpoints/${randomUUID()}/epoch-1-${Date.now()}.tar.gz`
const read = async (stream: Readable) => { const parts: Buffer[] = []; for await (const part of stream) parts.push(part as Buffer); return Buffer.concat(parts) }

describe("checkpoint backend selection", () => {
  it("keeps S3 when configured, defaults to PostgreSQL and makes local an explicit choice", () => {
    assert.equal(checkpointBackend(loadConfig({ MOYAI_S3_BUCKET: "bucket" })), "s3")
    assert.equal(checkpointBackend(loadConfig({})), "postgres")
    assert.equal(checkpointBackend(loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local" })), "local")
    assert.equal(checkpointBackend(loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_S3_BUCKET: "bucket" })), "local")
    assert.throws(() => checkpointBackend(loadConfig({ MOYAI_CHECKPOINT_STORAGE: "s3" })), /requires MOYAI_S3_BUCKET/)
    assert.throws(() => loadConfig({ MOYAI_CHECKPOINT_STORAGE: "disk" }), /checkpointStorage/)
  })

  it("fails startup for PostgreSQL storage without a database or signed transfers instead of falling back", async () => {
    const secret = randomBytes(32).toString("hex")
    const proxy = { MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret, MOYAI_PUBLIC_URL: baseUrl, MOYAI_TEMPORAL_ENABLED: "false" }
    assert.throws(() => createCheckpointStorage(loadConfig(proxy)), /requires DATABASE_URL/)
    await assert.rejects(createServer({ config: loadConfig(proxy) }), /requires DATABASE_URL/)
    const dev = loadConfig({ DATABASE_URL: "postgres://unused.invalid/db", MOYAI_TEMPORAL_ENABLED: "false" })
    assert.throws(() => createCheckpointStorage(dev), /signed transfers/)
    await assert.rejects(createServer({ config: dev }), /signed transfers/)
    const storage = createCheckpointStorage(loadConfig({ ...proxy, DATABASE_URL: "postgres://unused.invalid/db" }))
    assert.match(await storage.getUploadUrl("checkpoints/a/b.tar.gz"), /^https:\/\/moyai\.example\.test\/api\/internal\/checkpoints\/.+\?expires=\d+&signature=[a-f0-9]{64}$/)
  })

  it("budgets the runner and abandonment window for every transfer the relay accepts, and only for it", () => {
    const secret = randomBytes(32).toString("hex")
    const proxy = { MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret, MOYAI_PUBLIC_URL: baseUrl, MOYAI_TEMPORAL_ENABLED: "false" }
    const relay = createCheckpointStorage(loadConfig({ ...proxy, DATABASE_URL: "postgres://unused.invalid/db" }))
    assert.equal(relay.checkpointTransferTimeoutMs, CHECKPOINT_TRANSFER_TIMEOUT_MS)
    // 512 MiB at 5 MiB/s is under the relay deadline (and under the 1 GiB cap) but beyond the old 90s budget.
    const MiB = 1024 ** 2
    const transferMs = (512 * MiB) / (5 * MiB) * 1000
    assert.ok(transferMs <= CHECKPOINT_TRANSFER_TIMEOUT_MS && transferMs > CHECKPOINT_RUNNER_BUDGET_MS)
    // The caller outlasts bundling plus the full relay transfer, so the relay always finishes or times out first.
    assert.ok(checkpointRunnerBudgetMs(relay) >= CHECKPOINT_RUNNER_BUDGET_MS + transferMs)
    assert.equal(checkpointRunnerBudgetMs(relay), CHECKPOINT_RUNNER_BUDGET_MS + CHECKPOINT_TRANSFER_TIMEOUT_MS)
    // Another worker may supersede the checkpoint only after the caller's deadline plus its margin...
    assert.equal(checkpointAbandonedAfterMs(relay), checkpointRunnerBudgetMs(relay) + CHECKPOINT_RECOVERY_MARGIN_MS)
    assert.ok(checkpointAbandonedAfterMs(relay) > CHECKPOINT_RUNNER_BUDGET_MS + transferMs, "a live transfer is not superseded")
    // ...and the signed upload URL stays valid for the whole window the caller waits.
    assert.ok(checkpointRunnerBudgetMs(relay) < CHECKPOINT_URL_TTL_MS)
    // Backends without a relay deadline keep the original budget.
    assert.equal(checkpointRunnerBudgetMs({}), CHECKPOINT_RUNNER_BUDGET_MS)
    const local = createCheckpointStorage(loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local" }))
    assert.equal(local.checkpointTransferTimeoutMs, undefined)
    assert.equal(checkpointRunnerBudgetMs(local), CHECKPOINT_RUNNER_BUDGET_MS)
  })

  it("accepts only relative checkpoint keys made of safe segments", () => {
    assert.equal(validCheckpointKey("checkpoints/9b2c/epoch-2-1765.tar.gz"), true)
    for (const key of ["", "/abs", "../x", "a/../b", "a//b", "a/./b", "a/b/", "a b", "a\\b", "x".repeat(256)]) assert.equal(validCheckpointKey(key), false, key)
  })
})

describe("checkpoint migration CLI", () => {
  it("prints both the checkpoint migration error and its underlying reason", () => {
    const message = "Checkpoint migration failed for checkpoints/session/epoch-1.tar.gz"
    const reason = "Destination archive differs from the source"
    assert.equal(checkpointMigrationErrorMessage(new Error(message, { cause: new Error(reason) })), `${message}: ${reason}`)
    assert.equal(checkpointMigrationErrorMessage(new Error(message)), message)
  })

  it("runs through a symlinked entry point", async t => {
    const directory = await mkdtemp(join(tmpdir(), "moyai-checkpoint-cli-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const entry = join(directory, "checkpoint-migrate-local.ts")
    await symlink(fileURLToPath(new URL("./checkpoint-migrate-local.ts", import.meta.url)), entry)
    const result = spawnSync(process.execPath, ["--import", "tsx", entry], {
      encoding: "utf8", env: { ...process.env, DATABASE_URL: "" },
    })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Usage: DATABASE_URL=/)
  })
})

describe("PostgreSQL checkpoint read batches", () => {
  const key = "checkpoints/session/epoch-1.tar.gz"
  const fixture = (chunks: number, getRows: (start: number, end: number) => Array<{ seq: number; data: Buffer }>, bytes = chunks) => {
    const ranges: number[][] = []
    const client = Object.assign(new EventEmitter(), {
      release: () => { releases++ },
      async query(sql: string, args: [string, string, number, number]) {
        if (sql.startsWith("SELECT generation")) return { rows: [{ generation: "generation", bytes: String(bytes), chunks }] }
        if (sql.startsWith("BEGIN") || sql === "ROLLBACK") return { rows: [] }
        assert.equal(sql, "SELECT seq, data FROM checkpoint_chunks WHERE key = $1 AND generation = $2 AND seq >= $3 AND seq < $4 ORDER BY seq ASC")
        const [actualKey, generation, start, end] = args
        assert.deepEqual([actualKey, generation], [key, "generation"])
        ranges.push([start, end])
        return { rows: getRows(start, end) }
      },
    })
    let releases = 0
    const pool = { connect: async () => client } as unknown as pg.Pool
    return { store: new PostgresCheckpointStore(pool), ranges, releases: () => releases }
  }
  const rows = (start: number, end: number) => Array.from({ length: end - start }, (_, index) => ({ seq: start + index, data: Buffer.from([start + index]) }))

  it("reads ordered batches and caps the last batch at the archive length", async () => {
    const { store, ranges, releases } = fixture(19, rows)
    const archive = await store.open(key)
    assert.ok(archive)
    assert.deepEqual(await read(archive.stream), Buffer.from(rows(0, 19).map(row => row.seq)))
    assert.deepEqual(ranges, [[0, 8], [8, 16], [16, 19]])
    assert.equal(releases(), 1)
  })

  it("logs chunk read and HTTP drain waits when serving a checkpoint", async t => {
    const chunk = Buffer.alloc(1024 * 1024, 7)
    const { store, ranges } = fixture(2, () => [{ seq: 0, data: chunk }, { seq: 1, data: chunk }], 2 * chunk.length)
    const app = Fastify()
    t.after(() => app.close())
    const secret = randomBytes(32).toString("hex")
    registerPostgresCheckpointRelay(app, store, secret)
    const info = t.mock.method(console, "info", () => {})
    const origin = await app.listen({ host: "127.0.0.1", port: 0 })
    const response = await fetch(signCheckpointUrl(origin, key, "GET", secret))
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([chunk, chunk]))
    assert.deepEqual(ranges, [[0, 2]])
    const args: readonly unknown[] | undefined = info.mock.calls.find(call => (call.arguments as unknown[])[0] === "[moyai-checkpoint] served")?.arguments
    assert.ok(args)
    const timing = args[1] as { key: string; bytes: number; durationMs: number; dbReadMs: number; writeWaitMs: number }
    assert.equal(timing.key, key)
    assert.equal(timing.bytes, 2 * chunk.length)
    assert.ok(timing.dbReadMs > 0)
    assert.ok(timing.writeWaitMs > 0)
    assert.ok(timing.durationMs >= timing.dbReadMs)
    assert.ok(timing.durationMs >= timing.writeWaitMs)
  })

  it("rejects missing or out-of-order chunks before yielding the batch", async () => {
    for (const corrupt of [() => rows(0, 3).slice(1), () => rows(0, 3).reverse()]) {
      const { store, releases } = fixture(3, corrupt)
      const archive = await store.open(key)
      assert.ok(archive)
      const seen: Buffer[] = []
      archive.stream.on("data", chunk => seen.push(chunk))
      await assert.rejects(once(archive.stream, "close"), { message: "Checkpoint is incomplete." })
      assert.deepEqual(seen, [])
      assert.equal(releases(), 1)
    }
  })

  it("emits nothing for an empty archive and releases its connection", async () => {
    const { store, ranges, releases } = fixture(0, rows)
    const archive = await store.open(key)
    assert.ok(archive)
    assert.deepEqual(await read(archive.stream), Buffer.alloc(0))
    assert.deepEqual(ranges, [])
    assert.equal(releases(), 1)
  })

  it("stops emitting queued chunks and releases the connection on destroy", async () => {
    const { store, ranges, releases } = fixture(19, rows)
    const archive = await store.open(key)
    assert.ok(archive)
    const seen: Buffer[] = []
    archive.stream.on("data", chunk => {
      seen.push(chunk)
      archive.stream.destroy()
    })
    await once(archive.stream, "close")
    assert.deepEqual(seen, [Buffer.from([0])])
    assert.deepEqual(ranges, [[0, 8]])
    assert.equal(releases(), 1)
  })
})

describe("PostgreSQL checkpoint relay", { skip: !databaseUrl }, () => {
  const connect = async (t: TestContext, isolated = false) => {
    const url = new URL(databaseUrl!)
    const database = isolated ? `moyai_checkpoint_${randomUUID().replaceAll("-", "")}` : undefined
    if (database) {
      const admin = new pg.Pool({ connectionString: databaseUrl })
      try {
        await admin.query(`CREATE DATABASE "${database}"`)
      } finally {
        await admin.end()
      }
      if (url.protocol === "socket:") url.searchParams.set("db", database)
      else url.pathname = `/${database}`
    }
    const pool = new pg.Pool({ connectionString: url.toString(), max: 6 })
    const keys: string[] = []
    const sessionIds: string[] = []
    t.after(async () => {
      try {
        if (!database) {
          await pool.query("DELETE FROM checkpoint_chunks WHERE key = ANY($1)", [keys])
          await pool.query("DELETE FROM checkpoint_archives WHERE key = ANY($1)", [keys])
          await pool.query("DELETE FROM sessions WHERE latest_checkpoint_key = ANY($1) OR id = ANY($2)", [keys, sessionIds])
        }
      } finally {
        await pool.end()
        if (database) {
          const admin = new pg.Pool({ connectionString: databaseUrl })
          try {
            await admin.query(`DROP DATABASE "${database}"`)
          } finally {
            await admin.end()
          }
        }
      }
    })
    await new PostgresStore(pool).init()
    const track = () => { const key = newKey(); keys.push(key); return key }
    const rows = async (key: string) => ({
      archives: (await pool.query("SELECT 1 FROM checkpoint_archives WHERE key = $1", [key])).rowCount,
      chunks: (await pool.query("SELECT 1 FROM checkpoint_chunks WHERE key = $1", [key])).rowCount,
    })
    const idle = () => pool.totalCount === pool.idleCount
    return { pool, track, rows, idle, sessionIds }
  }

  it("copies each referenced local archive once under the same key and verifies the stored bytes", async t => {
    const { pool, track, rows } = await connect(t)
    const root = await mkdtemp(join(tmpdir(), "moyai-checkpoint-stage-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const key = track()
    const absent = track()
    const source = join(root, key)
    const expected = randomBytes(130)
    await mkdir(dirname(source), { recursive: true })
    await writeFile(source, expected)
    const store = new PostgresCheckpointStore(pool, { chunkBytes: 64 })
    const db = await pool.connect()
    try {
      await db.query("CREATE TEMP TABLE sessions (latest_checkpoint_key text)")
      await db.query("INSERT INTO sessions VALUES ($1), ($1), (NULL)", [key])
      const bounded = new PostgresCheckpointStore(pool, { maxBytes: expected.length - 1 })
      await assert.rejects(migrateLocalCheckpoints(db, bounded, root), (error: Error) =>
        error.cause instanceof Error && /exceeds the PostgreSQL relay limit/.test(error.cause.message))
      assert.deepEqual(await rows(key), { archives: 0, chunks: 0 })
      assert.deepEqual(await migrateLocalCheckpoints(db, store, root), { copied: 1, alreadyVerified: 0 })
      assert.deepEqual(await read((await store.open(key))!.stream), expected)
      assert.deepEqual(await migrateLocalCheckpoints(db, store, root), { copied: 0, alreadyVerified: 1 })

      await writeFile(source, randomBytes(expected.length))
      await assert.rejects(migrateLocalCheckpoints(db, store, root), (error: Error) =>
        error.cause instanceof Error && /Destination archive differs/.test(error.cause.message))
      assert.deepEqual(await read((await store.open(key))!.stream), expected)

      await db.query("UPDATE sessions SET latest_checkpoint_key = $1", [absent])
      await assert.rejects(migrateLocalCheckpoints(db, store, root), (error: Error) =>
        (error.cause as NodeJS.ErrnoException)?.code === "ENOENT")
      assert.deepEqual(await rows(absent), { archives: 0, chunks: 0 })
    } finally {
      db.release(true)
    }
  })

  it("serves a signed PUT on one server and the exact bytes from a GET on another", async t => {
    const secret = randomBytes(32).toString("hex")
    const config = loadConfig({
      DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret,
      MOYAI_PUBLIC_URL: baseUrl, MOYAI_SANDBOX_ENDPOINTS: "http://unused-runner.invalid", MOYAI_STATIC_DIR: join(tmpdir(), "moyai-no-static"),
    })
    const { track, rows } = await connect(t)
    const a = await createServer({ config })
    const b = await createServer({ config })
    t.after(async () => { await a.close(); await b.close() })
    await a.app.listen({ host: "127.0.0.1", port: 0 })
    await b.app.listen({ host: "127.0.0.1", port: 0 })
    const origin = (server: typeof a) => `http://127.0.0.1:${(server.app.server.address() as { port: number }).port}`
    const storage = createCheckpointStorage(config)
    const key = track()
    const bytes = randomBytes(3 * 1024 * 1024 + 12_345)
    const put = (url: string, body: Buffer) => fetch(origin(a) + relativeUrl(url), { method: "PUT", headers: { "content-type": "application/gzip" }, body })

    const upload = await storage.getUploadUrl(key)
    const download = await storage.getDownloadUrl(key)
    assert.equal((await fetch(origin(b) + relativeUrl(download))).status, 404)
    const tiny = Buffer.from("unsigned")
    assert.equal((await put(`/api/internal/checkpoints/${encodeURIComponent(key)}`, tiny)).status, 401)
    assert.equal((await put(download, tiny)).status, 401)
    assert.equal((await rows(key)).archives, 0)
    const stored = await put(upload, bytes)
    assert.equal(stored.status, 200)
    assert.equal((await stored.json() as { bytes: number }).bytes, bytes.length)
    assert.equal((await rows(key)).chunks, 4)

    const fetched = await fetch(origin(b) + relativeUrl(download))
    assert.equal(fetched.status, 200)
    assert.equal(fetched.headers.get("content-length"), String(bytes.length))
    assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), bytes)
    assert.equal((await fetch(origin(b) + relativeUrl(upload))).status, 401)

    // Replacement on the other server is atomic and leaves one generation.
    const replacement = randomBytes(1_500_000)
    assert.equal((await fetch(origin(b) + relativeUrl(upload), { method: "PUT", body: replacement })).status, 200)
    assert.deepEqual(Buffer.from(await (await fetch(origin(a) + relativeUrl(download))).arrayBuffer()), replacement)
    assert.equal((await rows(key)).chunks, 2)

    // Oversize uploads are refused up front and publish nothing.
    const huge = track()
    const hugeUrl = origin(a) + relativeUrl(await storage.getUploadUrl(huge))
    assert.equal(await new Promise<number | undefined>(resolve => {
      const req = request(hugeUrl, { method: "PUT", headers: { "content-length": String(1024 ** 3 + 1) } }, res => {
        res.resume()
        resolve(res.statusCode)
      })
      req.end()
    }), 413)
    assert.equal((await rows(huge)).archives, 0)

    // A client that disconnects mid-upload publishes nothing.
    const partial = track()
    const target = new URL(origin(a) + relativeUrl(await storage.getUploadUrl(partial)))
    await new Promise<void>(resolve => {
      const req = request({ method: "PUT", hostname: target.hostname, port: target.port, path: target.pathname + target.search, headers: { "content-length": String(5 * 1024 * 1024), "content-type": "application/gzip" } })
      req.on("error", () => resolve())
      req.on("close", () => resolve())
      req.write(randomBytes(2 * 1024 * 1024), () => setTimeout(() => req.destroy(), 100))
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.deepEqual(await rows(partial), { archives: 0, chunks: 0 })
    assert.equal((await fetch(origin(b) + relativeUrl(await storage.getDownloadUrl(partial)))).status, 404)
  })

  it("streams archives above the old limit and enforces the configured relay limit", async t => {
    const { track, rows } = await connect(t)
    const megabyte = 1024 * 1024
    const bytes = 65 * megabyte
    const config = {
      ...loadConfig({
        DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "false", MOYAI_PUBLIC_URL: baseUrl,
        MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: randomBytes(32).toString("hex"),
      }),
      checkpointMaxBytes: bytes,
    }
    const server = await createServer({ config })
    t.after(() => server.close())
    const origin = await server.app.listen({ host: "127.0.0.1", port: 0 })
    const storage = createCheckpointStorage(config)
    const key = track()
    const upload = origin + relativeUrl(await storage.getUploadUrl(key))
    const chunk = new Uint8Array(megabyte)
    let remaining = bytes
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!remaining) return controller.close()
        remaining -= chunk.length
        controller.enqueue(chunk)
      },
    })
    const options = { method: "PUT", headers: { "content-length": String(bytes) }, body, duplex: "half" as const }
    const response = await fetch(upload, options)
    assert.equal(response.status, 200, await response.text())
    assert.equal((await rows(key)).chunks, 65)
    const download = await fetch(origin + relativeUrl(await storage.getDownloadUrl(key)))
    assert.equal(download.status, 200)
    let received = 0
    for await (const chunk of download.body!) received += chunk.length
    assert.equal(received, bytes)

    const rejected = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(upload, { method: "PUT", headers: { "content-length": String(bytes + 1) } }, res => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on("error", reject)
      req.end()
    })
    assert.equal(rejected, 413)
    assert.equal((await rows(key)).chunks, 65)
  })

  it("rolls back failed, oversize and mismatched uploads and keeps the previous archive on failed replacement", async t => {
    const { pool, track, rows, idle } = await connect(t)
    const small = new PostgresCheckpointStore(pool, { chunkBytes: 4, maxBytes: 10 })
    const key = track()
    assert.equal(await small.put(key, Readable.from([Buffer.from("abcdefgh")])), 8)
    const failing = Readable.from((async function* () { yield Buffer.from("123456"); throw new Error("sender failed") })())
    await assert.rejects(small.put(key, failing), /sender failed/)
    const kept = await small.open(key)
    assert.equal(kept?.bytes, 8)
    assert.equal((await read(kept!.stream)).toString(), "abcdefgh")
    assert.equal((await rows(key)).chunks, 2)

    const cases: Array<[string[], number | undefined, number]> = [
      [["1234", "5678", "9012"], undefined, 413],
      [["12345"], 99, 413],
      [["1234"], 3, 400],
      [["1234"], 9, 400],
    ]
    for (const [body, declared, status] of cases) {
      const other = track()
      await assert.rejects(small.put(other, Readable.from(body.map(part => Buffer.from(part))), declared), (err: { statusCode?: number }) => err.statusCode === status)
      assert.deepEqual(await rows(other), { archives: 0, chunks: 0 })
    }
    assert.equal(idle(), true)
  })

  it("streams a consistent snapshot, returns nothing for a missing key and frees connections on disconnect", async t => {
    const { pool, track, idle } = await connect(t)
    const store = new PostgresCheckpointStore(pool, { chunkBytes: 1024 })
    const key = track()
    const original = randomBytes(10_000)
    await store.put(key, Readable.from([original]))
    assert.equal(await store.open(track()), undefined)
    assert.equal(idle(), true)

    const snapshot = await store.open(key)
    assert.ok(snapshot)
    const iterator = snapshot.stream[Symbol.asyncIterator]()
    const seen = [(await iterator.next()).value as Buffer]
    await store.put(key, Readable.from([randomBytes(5_000)]))
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) seen.push(next.value as Buffer)
    assert.deepEqual(Buffer.concat(seen), original)

    const abandoned = await store.open(key)
    abandoned!.stream.resume()
    abandoned!.stream.destroy()
    await new Promise(resolve => abandoned!.stream.once("close", resolve))
    assert.equal(idle(), true)
  })

  it("bounds concurrent transfers and the lifetime of a stalled upload", async t => {
    const { pool, track, rows, idle } = await connect(t)
    const store = new PostgresCheckpointStore(pool, { maxTransfers: 1, timeoutMs: 200 })
    const key = track()
    await store.put(key, Readable.from([Buffer.from("data")]))
    const held = await store.open(key)
    await assert.rejects(store.open(key), (err: { statusCode?: number }) => err.statusCode === 503)
    await assert.rejects(store.put(track(), Readable.from([Buffer.from("x")])), (err: { statusCode?: number }) => err.statusCode === 503)
    held!.stream.destroy()
    await new Promise(resolve => held!.stream.once("close", resolve))
    const stalled = track()
    const never = new Readable({ read() {} })
    never.push(Buffer.from("partial"))
    await assert.rejects(store.put(stalled, never), (err: { statusCode?: number }) => err.statusCode === 408)
    assert.deepEqual(await rows(stalled), { archives: 0, chunks: 0 })
    assert.equal(idle(), true)
    assert.equal((await store.put(track(), Readable.from([Buffer.from("again")]))), 5)
  })

  it("collects only old archives that no session references", async t => {
    const { pool, track, rows } = await connect(t)
    const store = new PostgresCheckpointStore(pool)
    const referenced = track()
    const sharedBySecond = track()
    const orphan = track()
    const young = track()
    for (const key of [referenced, sharedBySecond, orphan, young]) await store.put(key, Readable.from([Buffer.from(key)]))
    // Two sessions (a harness switch links them) share one key; the producer is gone.
    for (const [id, key] of [[randomUUID(), referenced], [randomUUID(), sharedBySecond]] as const) {
      await pool.query(`INSERT INTO sessions (id, title, user_id, harness_id, blueprint_id, model_id, latest_checkpoint_key)
        VALUES ($1, 'checkpoint retention', 'user-retention', 'claude-code', 'portable-default', 'model', $2)`, [id, key])
    }
    await pool.query("UPDATE checkpoint_archives SET created_at = now() - interval '3 days' WHERE key = ANY($1)", [[referenced, sharedBySecond, orphan]])
    await store.sweep()
    assert.equal((await rows(referenced)).archives, 1)
    assert.equal((await rows(sharedBySecond)).chunks, 1)
    assert.deepEqual(await rows(orphan), { archives: 0, chunks: 0 })
    assert.equal((await rows(young)).archives, 1)
    // Once a session moves on, the superseded archive is removed after the grace period.
    await pool.query("UPDATE sessions SET latest_checkpoint_key = NULL WHERE latest_checkpoint_key = $1", [referenced])
    await store.sweep()
    assert.deepEqual(await rows(referenced), { archives: 0, chunks: 0 })
    assert.equal((await rows(sharedBySecond)).archives, 1)
  })

  it("serializes session pointer publication with cleanup in both orders", async t => {
    const { pool, track, rows, sessionIds } = await connect(t, true)
    const checkpoints = new PostgresCheckpointStore(pool)
    const sessions = new PostgresStore(pool)
    const users = "user-gc-race"
    const session = async () => {
      const id = randomUUID()
      await pool.query(`INSERT INTO sessions (id, title, user_id, harness_id, blueprint_id, model_id)
        VALUES ($1, 'gc race', $2, 'claude-code', 'portable-default', 'model')`, [id, users])
      sessionIds.push(id)
      return id
    }
    const pointer = async (id: string) => (await pool.query("SELECT latest_checkpoint_key AS key FROM sessions WHERE id = $1", [id])).rows[0].key
    const archive = async () => {
      const key = track()
      await checkpoints.put(key, Readable.from([Buffer.from(key)]))
      await pool.query("UPDATE checkpoint_archives SET created_at = now() - interval '3 days' WHERE key = $1", [key])
      return key
    }

    // Publisher first: its row lock is held, so cleanup skips the archive, and the pointer then protects it.
    const first = await archive()
    const holder = await session()
    await sessions.withSession(holder, async (tx) => {
      await tx.updateSession(holder, { latestCheckpointKey: first }, true)
      await checkpoints.sweep()
      assert.equal((await rows(first)).archives, 1)
    })
    await checkpoints.sweep()
    assert.equal(await pointer(holder), first)
    assert.deepEqual(await rows(first), { archives: 1, chunks: 1 })

    // Cleanup first, committed: a harness switch that captured the old key is refused and publishes nothing.
    const stale = await archive()
    assert.equal(await checkpoints.sweep() > 0, true)
    assert.deepEqual(await rows(stale), { archives: 0, chunks: 0 })
    const late = await session()
    await assert.rejects(sessions.updateSession(late, { latestCheckpointKey: stale }, true), CheckpointArchiveGone)
    assert.equal(await pointer(late), null)

    // Cleanup holds the row lock when the publisher arrives: the publisher waits, then is refused.
    const contested = await archive()
    const waiting = await session()
    const gc = await pool.connect()
    try {
      await gc.query("BEGIN")
      const [{ pid }] = (await gc.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows
      await gc.query("SELECT 1 FROM checkpoint_archives WHERE key = $1 FOR UPDATE", [contested])
      const attempt = sessions.updateSession(waiting, { latestCheckpointKey: contested }, true).then(() => undefined, (err: unknown) => err)
      const deadline = Date.now() + 5_000
      for (;;) {
        const blocked = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%checkpoint_archives%FOR SHARE%'`, [pid])
        if (blocked.rowCount) break
        assert.ok(Date.now() < deadline, "pointer update never waited for cleanup's archive lock")
        await new Promise(resolve => setImmediate(resolve))
      }
      await gc.query("DELETE FROM checkpoint_chunks WHERE key = $1", [contested])
      await gc.query("DELETE FROM checkpoint_archives WHERE key = $1", [contested])
      await gc.query("COMMIT")
      assert.ok((await attempt) instanceof CheckpointArchiveGone)
    } finally {
      await gc.query("ROLLBACK")
      gc.release()
    }
    assert.equal(await pointer(waiting), null)

    // Keys the relay never stored (S3, local, earlier references) still publish.
    const external = await session()
    await sessions.updateSession(external, { latestCheckpointKey: `checkpoints/${randomUUID()}/legacy.tar.gz` })
    assert.ok(await pointer(external))
  })
})
