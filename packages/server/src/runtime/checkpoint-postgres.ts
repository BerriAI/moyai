import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import pg from "pg"
import type { FastifyInstance } from "fastify"
import { CHECKPOINT_TRANSFER_TIMEOUT_MS } from "@moyai/shared"
import { verifyCheckpointSignature } from "./checkpoint-auth.js"

const DEFAULT_CHECKPOINT_MAX_BYTES = 1024 ** 3
export const CHECKPOINT_CHUNK_BYTES = 1024 * 1024
const READ_BATCH_CHUNKS = 8
/** Transfers use their own small pool so slow clients cannot take connections from queries and turns. */
export const CHECKPOINT_MAX_TRANSFERS = 4
export { CHECKPOINT_TRANSFER_TIMEOUT_MS }
/** An archive is never collected within this window of its upload, whatever references it. */
export const CHECKPOINT_GRACE_MS = 24 * 60 * 60_000
const CLEANUP_INTERVAL_MS = 10 * 60_000
const CLEANUP_BATCH = 50
const CLEANUP_MAX_BATCHES = 5

class CheckpointError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

/** Keys are `checkpoints/<session>/epoch-N-time.tar.gz`: relative, no empty or dot segments. */
export function validCheckpointKey(key: string): boolean {
  return key.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(key)
}

export interface PostgresCheckpointOptions {
  maxTransfers?: number
  timeoutMs?: number
  graceMs?: number
  chunkBytes?: number
  maxBytes?: number | (() => number)
}

export function createCheckpointPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: CHECKPOINT_MAX_TRANSFERS + 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: CHECKPOINT_TRANSFER_TIMEOUT_MS,
  })
  pool.on("error", err => console.warn("Checkpoint database connection failed:", err.message))
  return pool
}

export class PostgresCheckpointStore {
  private active = 0
  private closing = false
  private readonly cancels = new Set<() => void>()
  private sweeping: Promise<number> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly maxTransfers: number
  private readonly timeoutMs: number
  private readonly graceMs: number
  private readonly chunkBytes: number
  private readonly maxBytesSource: number | (() => number)

  constructor(private readonly pool: pg.Pool, options: PostgresCheckpointOptions = {}) {
    this.maxTransfers = options.maxTransfers ?? CHECKPOINT_MAX_TRANSFERS
    this.timeoutMs = options.timeoutMs ?? CHECKPOINT_TRANSFER_TIMEOUT_MS
    this.graceMs = options.graceMs ?? CHECKPOINT_GRACE_MS
    this.chunkBytes = options.chunkBytes ?? CHECKPOINT_CHUNK_BYTES
    this.maxBytesSource = options.maxBytes ?? DEFAULT_CHECKPOINT_MAX_BYTES
  }

  get maxBytes(): number {
    return typeof this.maxBytesSource === "function" ? this.maxBytesSource() : this.maxBytesSource
  }

  get routeBodyLimit(): number {
    return typeof this.maxBytesSource === "function" ? DEFAULT_CHECKPOINT_MAX_BYTES : this.maxBytesSource
  }

  /** Reserves one of the bounded transfer slots; the returned function frees it. */
  private reserve(cancel: () => void): () => void {
    if (this.closing || this.active >= this.maxTransfers) {
      throw new CheckpointError("Too many checkpoint transfers are in progress. Retry shortly.", 503)
    }
    this.active++
    this.cancels.add(cancel)
    let freed = false
    return () => {
      if (freed) return
      freed = true
      this.active--
      this.cancels.delete(cancel)
    }
  }

  /**
   * Streams `body` into chunks inside one transaction and publishes the archive only on commit.
   * Any failure (oversize, length mismatch, disconnect, timeout) rolls everything back.
   */
  async put(key: string, body: Readable, declaredBytes?: number): Promise<number> {
    const limit = this.maxBytes
    const tooLarge = () => new CheckpointError(`Checkpoint exceeds the relay limit of ${limit} bytes.`, 413)
    if (declaredBytes !== undefined && declaredBytes > limit) {
      throw tooLarge()
    }
    // Destroy without an error argument: an 'error' event with no listener would crash the process.
    let reason: Error | undefined
    const abort = (err?: Error) => {
      reason ??= err
      if (!body.destroyed) body.destroy()
    }
    const free = this.reserve(() => abort(new CheckpointError("Server is shutting down.", 503)))
    const timer = setTimeout(() => abort(new CheckpointError("Checkpoint upload timed out.", 408)), this.timeoutMs)
    let client: pg.PoolClient | undefined
    let poisoned = false
    const onDatabaseError = (err: Error) => {
      poisoned = true
      abort(err)
    }
    try {
      client = await this.pool.connect()
      client.on("error", onDatabaseError)
      if (reason) throw reason
      await client.query("BEGIN")
      const generation = randomUUID()
      const parts: Buffer[] = []
      let pending = 0
      let seq = 0
      let total = 0
      const writeChunks = async (final: boolean) => {
        while (pending >= this.chunkBytes || (final && pending > 0)) {
          const all = parts.length === 1 ? parts[0]! : Buffer.concat(parts)
          const chunk = all.subarray(0, this.chunkBytes)
          const rest = all.subarray(chunk.length)
          parts.length = 0
          if (rest.length) parts.push(rest)
          pending = rest.length
          await client!.query(
            "INSERT INTO checkpoint_chunks (key, generation, seq, data) VALUES ($1, $2, $3, $4)",
            [key, generation, seq++, chunk],
          )
        }
      }
      // The loop pulls the next piece only after the previous insert finishes, so a slow
      // database slows the sender instead of buffering the archive in memory.
      for await (const piece of body) {
        const buffer = Buffer.isBuffer(piece) ? piece : Buffer.from(piece)
        total += buffer.length
        if (total > limit) throw tooLarge()
        parts.push(buffer)
        pending += buffer.length
        await writeChunks(false)
      }
      if (reason) throw reason
      if (declaredBytes !== undefined && declaredBytes !== total) {
        throw new CheckpointError("Checkpoint body length did not match Content-Length.", 400)
      }
      await writeChunks(true)
      if (reason) throw reason
      await client.query(`
        INSERT INTO checkpoint_archives (key, generation, bytes, chunks, created_at)
        VALUES ($1, $2, $3, $4, clock_timestamp())
        ON CONFLICT (key) DO UPDATE SET generation = EXCLUDED.generation, bytes = EXCLUDED.bytes,
          chunks = EXCLUDED.chunks, created_at = EXCLUDED.created_at`, [key, generation, total, seq])
      await client.query("DELETE FROM checkpoint_chunks WHERE key = $1 AND generation <> $2", [key, generation])
      if (reason) throw reason
      await client.query("COMMIT")
      return total
    } catch (err) {
      if (client) await client.query("ROLLBACK").catch(() => { poisoned = true })
      abort()
      throw reason ?? err
    } finally {
      clearTimeout(timer)
      client?.off("error", onDatabaseError)
      client?.release(poisoned || undefined)
      free()
    }
  }

  /** Opens a consistent snapshot of one archive. The returned stream owns the connection until it closes. */
  async open(key: string, timing?: { dbReadMs: number }): Promise<{ bytes: number; stream: Readable } | undefined> {
    let stream: Readable | undefined
    let reason: Error | undefined
    const abort = (err: Error) => {
      reason ??= err
      stream?.destroy(err)
    }
    const free = this.reserve(() => abort(new CheckpointError("Server is shutting down.", 503)))
    let client: pg.PoolClient | undefined
    let finished = false
    const timer = setTimeout(() => abort(new CheckpointError("Checkpoint download timed out.", 408)), this.timeoutMs)
    const onDatabaseError = (err: Error) => abort(err)
    const finish = async () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try {
        await client?.query("ROLLBACK")
        client?.off("error", onDatabaseError)
        client?.release()
      } catch {
        client?.off("error", onDatabaseError)
        client?.release(true)
      }
      free()
    }
    try {
      client = await this.pool.connect()
      client.on("error", onDatabaseError)
      if (reason) throw reason
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      const { rows } = await client.query<{ generation: string; bytes: string; chunks: number }>(
        "SELECT generation, bytes, chunks FROM checkpoint_archives WHERE key = $1", [key])
      if (reason) throw reason
      const manifest = rows[0]
      if (!manifest) {
        await finish()
        return undefined
      }
      let seq = 0
      let reading = false
      const queue: Buffer[] = []
      const conn = client
      stream = new Readable({
        read() {
          if (reading) return
          const next = queue.shift()
          if (next !== undefined) { this.push(next); return }
          if (seq >= manifest.chunks) { this.push(null); return }
          const batchStart = seq
          const batchEnd = Math.min(batchStart + READ_BATCH_CHUNKS, manifest.chunks)
          reading = true
          const readStarted = performance.now()
          conn.query<{ seq: number; data: Buffer }>(
            "SELECT seq, data FROM checkpoint_chunks WHERE key = $1 AND generation = $2 AND seq >= $3 AND seq < $4 ORDER BY seq ASC",
            [key, manifest.generation, batchStart, batchEnd],
          ).then(result => {
            if (timing) timing.dbReadMs += performance.now() - readStarted
            reading = false
            if (this.destroyed) return
            const rows = result.rows
            if (rows.length !== batchEnd - batchStart || rows.some((row, index) => row.seq !== batchStart + index)) {
              this.destroy(new Error("Checkpoint is incomplete."))
              return
            }
            seq = batchEnd
            queue.push(...rows.slice(1).map(row => row.data))
            this.push(rows[0].data)
          }, err => { reading = false; this.destroy(err) })
        },
        destroy(err, callback) {
          queue.length = 0
          void finish().then(() => callback(err), () => callback(err))
        },
      })
      return { bytes: Number(manifest.bytes), stream }
    } catch (err) {
      await finish()
      throw err
    }
  }

  /**
   * Deletes archives no session references once they are older than the grace period. Candidates are
   * row-locked (concurrent sweeps skip each other), then references are checked again in a fresh
   * statement before anything is deleted, so one that was published meanwhile survives.
   */
  async sweep(): Promise<number> {
    if (this.closing) return 0
    this.sweeping ??= this.sweepBatches().finally(() => { this.sweeping = undefined })
    return this.sweeping
  }

  private async sweepBatches(): Promise<number> {
    let removed = 0
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES && !this.closing; batch++) {
      const client = await this.pool.connect()
      let count = 0
      let poisoned = false
      try {
        await client.query("BEGIN")
        const candidates = await client.query<{ key: string }>(`
          SELECT key FROM checkpoint_archives c
          WHERE c.created_at < clock_timestamp() - $1 * interval '1 millisecond'
            AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.latest_checkpoint_key = c.key)
          ORDER BY c.created_at LIMIT $2 FOR UPDATE SKIP LOCKED`, [this.graceMs, CLEANUP_BATCH])
        if (candidates.rows.length) {
          const deleted = await client.query<{ key: string }>(`
            DELETE FROM checkpoint_archives a WHERE a.key = ANY($1::text[])
              AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.latest_checkpoint_key = a.key)
            RETURNING a.key`, [candidates.rows.map(row => row.key)])
          const keys = deleted.rows.map(row => row.key)
          if (keys.length) await client.query("DELETE FROM checkpoint_chunks WHERE key = ANY($1::text[])", [keys])
          count = keys.length
        }
        await client.query("COMMIT")
        removed += count
        if (candidates.rows.length < CLEANUP_BATCH) break
      } catch (err) {
        await client.query("ROLLBACK").catch(() => { poisoned = true })
        throw err
      } finally {
        client.release(poisoned || undefined)
      }
    }
    return removed
  }

  startCleanup(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.sweep().catch(err => console.warn("Checkpoint cleanup failed:", err.message)), CLEANUP_INTERVAL_MS)
    this.timer.unref()
  }

  /** Stops cleanup, cancels in-flight transfers (rolling them back) and closes the pool. */
  async close(): Promise<void> {
    this.closing = true
    clearInterval(this.timer)
    for (const cancel of [...this.cancels]) cancel()
    await this.sweeping?.catch(() => {})
    await this.pool.end()
  }
}

/** Signed relay for runners: the same URL signatures as the local relay, with no unsigned mode. */
export function registerPostgresCheckpointRelay(app: FastifyInstance, checkpoints: PostgresCheckpointStore, secret: string): void {
  void app.register(async scope => {
    // The request stream is handed to the handler as-is; nothing buffers the body.
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload))
    const unauthorized = { error: "A valid, unexpired checkpoint transfer signature is required." }
    scope.put<{ Params: { key: string } }>("/api/internal/checkpoints/:key", { bodyLimit: checkpoints.routeBodyLimit }, async (req, reply) => {
      reply.header("connection", "close")
      if (!verifyCheckpointSignature(req.params.key, req.method, req.query, secret)) return reply.status(401).send(unauthorized)
      if (!validCheckpointKey(req.params.key)) return reply.status(400).send({ error: "Invalid checkpoint key" })
      const header = req.headers["content-length"]
      if (header !== undefined && !/^\d{1,12}$/.test(header)) return reply.status(400).send({ error: "Invalid Content-Length" })
      const body = req.body instanceof Readable ? req.body : Readable.from([])
      const started = performance.now()
      const bytes = await checkpoints.put(req.params.key, body, header === undefined ? undefined : Number(header))
      console.info("[moyai-checkpoint] stored", { key: req.params.key, bytes, durationMs: performance.now() - started })
      reply.removeHeader("connection")
      return reply.status(200).send({ ok: true, bytes })
    })
    scope.get<{ Params: { key: string } }>("/api/internal/checkpoints/:key", async (req, reply) => {
      if (!verifyCheckpointSignature(req.params.key, req.method, req.query, secret)) return reply.status(401).send(unauthorized)
      if (!validCheckpointKey(req.params.key)) return reply.status(400).send({ error: "Invalid checkpoint key" })
      const started = performance.now()
      const timing = { dbReadMs: 0, writeWaitMs: 0 }
      const found = await checkpoints.open(req.params.key, timing)
      if (!found) return reply.status(404).send({ error: "Checkpoint not found" })
      let drainStarted: number | undefined
      found.stream.on("pause", () => {
        if (reply.raw.writableNeedDrain) drainStarted ??= performance.now()
      })
      reply.raw.on("drain", () => {
        if (drainStarted === undefined) return
        timing.writeWaitMs += performance.now() - drainStarted
        drainStarted = undefined
      })
      reply.raw.once("close", () => found.stream.destroy())
      reply.raw.once("finish", () => console.info("[moyai-checkpoint] served", { key: req.params.key, bytes: found.bytes, durationMs: performance.now() - started, ...timing }))
      return reply.type("application/gzip").header("content-length", found.bytes).send(found.stream)
    })
  })
}
