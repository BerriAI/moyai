import { createHash } from "node:crypto"
import { createReadStream, realpathSync } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import type pg from "pg"
import { DEFAULT_CHECKPOINT_MAX_BYTES } from "@moyai/shared"
import { CHECKPOINT_SCHEMA_STATEMENTS } from "../db/schema.js"
import { createCheckpointPool, PostgresCheckpointStore, validCheckpointKey } from "./checkpoint-postgres.js"
import { RUNTIME_SETTINGS_KEY } from "./runtime-settings.js"

function fingerprint(maxBytes: number) {
  const hash = createHash("sha256")
  let bytes = 0
  return {
    add(chunk: Buffer) {
      bytes += chunk.length
      if (bytes > maxBytes) throw new Error("Archive exceeds the PostgreSQL relay limit")
      hash.update(chunk)
    },
    finish: () => ({ bytes, sha256: hash.digest("hex") }),
  }
}

async function digest(stream: Readable, maxBytes: number) {
  const result = fingerprint(maxBytes)
  try {
    for await (const chunk of stream) result.add(chunk)
    return result.finish()
  } finally {
    stream.destroy()
  }
}

async function* referencedKeys(db: pg.PoolClient) {
  let after: string | null = null
  for (;;) {
    const { rows }: pg.QueryResult<{ key: string }> = await db.query(`
      SELECT DISTINCT latest_checkpoint_key AS key FROM sessions
      WHERE latest_checkpoint_key IS NOT NULL AND ($1::text IS NULL OR latest_checkpoint_key > $1)
      ORDER BY key LIMIT 250
    `, [after])
    for (const { key } of rows) {
      if (!validCheckpointKey(key)) throw new Error("Invalid key in checkpoint inventory")
      yield key
    }
    if (rows.length < 250) return
    after = rows[rows.length - 1].key
  }
}

type Archives = Pick<PostgresCheckpointStore, "open" | "put" | "maxBytes">

async function copyArchive(archives: Archives, root: string, key: string) {
  const { maxBytes } = archives
  const source = await realpath(resolve(root, key))
  const path = relative(root, source)
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error("Archive resolves outside the staging directory")
  }
  const info = await stat(source)
  if (!info.isFile()) throw new Error("Source archive is not a regular file")
  if (info.size > maxBytes) throw new Error("Archive exceeds the PostgreSQL relay limit")
  const expected = await digest(createReadStream(source), maxBytes)
  const matches = (actual: typeof expected) => actual.bytes === expected.bytes && actual.sha256 === expected.sha256
  if (expected.bytes !== info.size) throw new Error("Source archive changed")
  const existing = await archives.open(key)
  if (existing) {
    const actual = await digest(existing.stream, maxBytes)
    if (actual.bytes !== existing.bytes || !matches(actual)) throw new Error("Destination archive differs from the source")
    return "alreadyVerified" as const
  }

  const upload = Readable.from((async function* () {
    const sent = fingerprint(maxBytes)
    for await (const chunk of createReadStream(source)) {
      sent.add(chunk)
      yield chunk
    }
    if (!matches(sent.finish())) throw new Error("Source archive changed during upload")
  })(), { objectMode: false })
  await archives.put(key, upload, expected.bytes).finally(() => upload.destroy())
  const stored = await archives.open(key)
  if (!stored) throw new Error("Destination archive was not found after upload")
  const actual = await digest(stored.stream, maxBytes)
  if (actual.bytes !== stored.bytes || !matches(actual)) throw new Error("Destination verification failed")
  return "copied" as const
}

export async function migrateLocalCheckpoints(db: pg.PoolClient, archives: Archives, sourceDir: string) {
  const root = await realpath(sourceDir)
  if (!(await stat(root)).isDirectory()) throw new Error("Expected a checkpoint staging directory")
  const counts = { copied: 0, alreadyVerified: 0 }
  const before = createHash("sha256")
  for await (const key of referencedKeys(db)) {
    before.update(key + "\n")
    try {
      counts[await copyArchive(archives, root, key)]++
    } catch (error) {
      throw new Error(`Checkpoint migration failed for ${key}`, { cause: error })
    }
  }
  const after = createHash("sha256")
  for await (const key of referencedKeys(db)) after.update(key + "\n")
  if (before.digest("hex") !== after.digest("hex")) throw new Error("Checkpoint inventory changed during migration")
  return counts
}

async function main() {
  const [sourceDir, ...extra] = process.argv.slice(2)
  const url = process.env.DATABASE_URL
  if (!sourceDir || extra.length || !url) throw new Error("Usage: DATABASE_URL=<database> node packages/server/dist/runtime/checkpoint-migrate-local.js <staged-checkpoints-directory>")
  const pool = createCheckpointPool(url)
  try {
    const db = await pool.connect()
    try {
      const { rows: [lock] } = await db.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(150494815, 1) AS locked")
      if (!lock.locked) throw new Error("Another checkpoint migration is running")
      for (const statement of CHECKPOINT_SCHEMA_STATEMENTS) await db.query(statement)
      let checkpointMaxBytes = DEFAULT_CHECKPOINT_MAX_BYTES
      try {
        const { rows: [row] } = await db.query<{ value?: { checkpointMaxBytes?: unknown } }>(
          "SELECT value FROM app_settings WHERE key = $1",
          [RUNTIME_SETTINGS_KEY],
        )
        const stored = row?.value?.checkpointMaxBytes
        if (typeof stored === "number" && Number.isInteger(stored) && stored >= 1) {
          checkpointMaxBytes = stored
        }
      } catch (err) {
        // Only ignore PostgreSQL undefined_table (42P01) in legacy migrations; stop on permission or connection errors.
        if ((err as { code?: string } | null)?.code !== "42P01") throw err
      }
      const store = new PostgresCheckpointStore(pool, { maxBytes: checkpointMaxBytes })
      const counts = await migrateLocalCheckpoints(db, store, sourceDir)
      console.info(counts)
    } finally {
      db.release(true)
    }
  } finally {
    await pool.end()
  }
}

export function checkpointMigrationErrorMessage(error: unknown) {
  if (!(error instanceof Error)) return "Checkpoint migration failed"
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message
}

function isMain(entry: string | undefined) {
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch {
    return false
  }
}

if (isMain(process.argv[1])) {
  main().catch(error => {
    console.error(checkpointMigrationErrorMessage(error))
    process.exitCode = 1
  })
}
