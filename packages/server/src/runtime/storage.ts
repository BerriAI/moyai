import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import type { AppConfig } from "../config.js"
import { checkpointSecret, signCheckpointUrl } from "./checkpoint-auth.js"

export interface CheckpointStorage {
  getUploadUrl(key: string): Promise<string>
  getDownloadUrl(key: string): Promise<string>
}

export function createCheckpointStorage(config: AppConfig): CheckpointStorage {
  if (config.s3Bucket) {
    const client = new S3Client({
      region: config.s3Region,
      ...(config.s3Endpoint ? { endpoint: config.s3Endpoint, forcePathStyle: true } : {}),
    })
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

  if (config.openSandboxDomain || (config.sandboxEndpoints && config.publicUrl !== "http://localhost:8787")) {
    const secret = checkpointSecret(config)
    let baseUrl = config.internalUrl ?? config.publicUrl
    while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1)
    return {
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
