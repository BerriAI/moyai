import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Readable } from "node:stream"
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { getEndpointFromInstructions } from "@smithy/core/endpoints"
import type { AppConfig } from "../config.js"
import { checkpointSecret, signCheckpointUrl } from "./checkpoint-auth.js"
import { CHECKPOINT_TRANSFER_TIMEOUT_MS } from "./checkpoint-postgres.js"

export interface CheckpointStorage {
  readonly requiresArchive?: boolean
  /** Longest time the backend lets one upload run; callers must wait at least this long for the runner. */
  readonly checkpointTransferTimeoutMs?: number
  getUploadUrl(key: string): Promise<string>
  getDownloadUrl(key: string): Promise<string>
}

export type CheckpointBackend = "s3" | "postgres" | "local"

/** MOYAI_S3_BUCKET keeps direct S3. Otherwise PostgreSQL, unless development opts into local files. */
export function checkpointBackend(config: AppConfig): CheckpointBackend {
  if (config.checkpointStorage === "s3" && !config.s3Bucket) {
    throw new Error("MOYAI_CHECKPOINT_STORAGE=s3 requires MOYAI_S3_BUCKET.")
  }
  return config.checkpointStorage ?? (config.s3Bucket ? "s3" : "postgres")
}

/** Fails at startup, with the fix, when the selected backend cannot work. */
export function assertCheckpointStorage(config: AppConfig): CheckpointBackend {
  const backend = checkpointBackend(config)
  if (backend === "postgres") {
    if (!config.databaseUrl) {
      throw new Error("PostgreSQL checkpoint storage requires DATABASE_URL. Set it, set MOYAI_S3_BUCKET, or set MOYAI_CHECKPOINT_STORAGE=local for single-process development.")
    }
    if (!checkpointSecret(config) || checkpointSecret(config)!.length < 32) {
      throw new Error("PostgreSQL checkpoint storage serves signed transfers and needs MOYAI_AUTH_MODE=proxy (MOYAI_AUTH_PROXY_SECRET), litellm or accounts (MOYAI_SESSION_SECRET) with at least 32 characters. Use MOYAI_S3_BUCKET, or MOYAI_CHECKPOINT_STORAGE=local for development.")
    }
  }
  return backend
}

export function createCheckpointStorage(config: AppConfig): CheckpointStorage {
  const backend = assertCheckpointStorage(config)
  if (backend === "s3") {
    const client = new S3Client(checkpointS3Config(config))
    const bucket = config.s3Bucket
    return {
      async getUploadUrl(key: string): Promise<string> {
        return getSignedUrl(
          client,
          new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: "application/gzip" }),
          { expiresIn: 600 },
        )
      },
      async getDownloadUrl(key: string): Promise<string> {
        return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
          expiresIn: 600,
        })
      },
    }
  }

  if (backend === "postgres" || config.openSandboxDomain || config.azureSandbox || (config.sandboxEndpoints && config.internalUrl !== "http://localhost:8787")) {
    const secret = checkpointSecret(config)
    let baseUrl = config.internalUrl
    while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1)
    return {
      requiresArchive: backend === "postgres",
      checkpointTransferTimeoutMs: backend === "postgres" ? CHECKPOINT_TRANSFER_TIMEOUT_MS : undefined,
      async getUploadUrl(key: string): Promise<string> {
        if (secret) return signCheckpointUrl(baseUrl, key, "PUT", secret)
        return `${baseUrl}/api/internal/checkpoints/${encodeURIComponent(key)}`
      },
      async getDownloadUrl(key: string): Promise<string> {
        if (secret) return signCheckpointUrl(baseUrl, key, "GET", secret)
        return `${baseUrl}/api/internal/checkpoints/${encodeURIComponent(key)}`
      },
    }
  }

  const baseDir = config.localCheckpointDir
  return {
    async getUploadUrl(key: string): Promise<string> {
      const fullPath = join(baseDir, key)
      await mkdir(join(fullPath, ".."), { recursive: true })
      return `file://${fullPath}`
    },
    async getDownloadUrl(key: string): Promise<string> {
      return `file://${join(baseDir, key)}`
    },
  }
}

/**
 * Files attached in web chat are kept where checkpoints are: in the bucket with S3, in the database otherwise.
 * The server moves the bytes itself. A file goes up as its plain bytes and its length, as a checkpoint does, so a
 * store that takes checkpoints takes attachments.
 */
export function createUploadBucket(config: AppConfig) {
  if (checkpointBackend(config) !== "s3") return undefined
  const client = new S3Client({ ...checkpointS3Config(config), requestChecksumCalculation: "WHEN_REQUIRED" })
  const at = (id: string) => ({ Bucket: config.s3Bucket, Key: `uploads/${id}` })
  // The person sees this, not the bucket's own error text.
  const failed = (error: { $metadata?: { httpStatusCode?: number } }): never => {
    throw new Error(`Attachment storage failed (${error.$metadata?.httpStatusCode ?? "no answer"}).`, { cause: error })
  }
  return {
    async put(id: string, size: number, source: AsyncIterable<Buffer>, signal: AbortSignal) {
      // The SDK keeps waiting on a body that failed. A file refused while it streams stops the request, and fails
      // with its own reason.
      const stop = new AbortController()
      let refused: unknown
      const Body = Readable.from(source).on("error", error => { refused = error; stop.abort() })
      try {
        await client.send(new PutObjectCommand({ ...at(id), Body, ContentLength: size }), { abortSignal: AbortSignal.any([signal, stop.signal]) })
          .catch(error => { throw refused ?? failed(error) })
      } finally { Body.destroy() }
    },
    async get(id: string) {
      const body = (await client.send(new GetObjectCommand(at(id))).catch(failed)).Body as Readable
      // The first network read can be shorter than an image signature.
      let head = Buffer.alloc(0)
      for await (const piece of body.iterator({ destroyOnReturn: false })) if ((head = Buffer.concat([head, piece])).length >= 16) break
      async function* read() { yield head; yield* body }
      return { head, body: Readable.from(read(), { objectMode: false }).once("close", () => body.destroy()) }
    },
    // One inclusive byte range, read natively by the bucket so a video seek never fetches the whole file.
    async range(id: string, start: number, end: number) {
      return (await client.send(new GetObjectCommand({ ...at(id), Range: `bytes=${start}-${end}` })).catch(failed)).Body as Readable
    },
    async remove(id: string) {
      await client.send(new DeleteObjectCommand(at(id)))
    },
  }
}
export type UploadBucket = NonNullable<ReturnType<typeof createUploadBucket>>

function checkpointS3Config(config: AppConfig) {
  return {
    region: config.s3Region,
    ...(config.s3Endpoint ? { endpoint: config.s3Endpoint, forcePathStyle: true } : {}),
  }
}

export async function allowedCheckpointOrigins(config: AppConfig): Promise<string[]> {
  const origins = new Set([new URL(config.internalUrl).origin])
  if (checkpointBackend(config) === "s3" && config.s3Bucket) {
    const client = new S3Client(checkpointS3Config(config))
    try {
      const location = { Bucket: config.s3Bucket, Key: "checkpoint" }
      const [upload, download] = await Promise.all([
        getEndpointFromInstructions(location, PutObjectCommand, client.config),
        getEndpointFromInstructions(location, GetObjectCommand, client.config),
      ])
      origins.add(upload.url.origin)
      origins.add(download.url.origin)
    } finally {
      client.destroy()
    }
  }
  return [...origins]
}
