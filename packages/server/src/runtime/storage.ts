import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import type { AppConfig } from "../config.js"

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
