import { createHmac, timingSafeEqual } from "node:crypto"
import type { AppConfig } from "../config.js"

export function checkpointSecret(config: AppConfig): string | undefined {
  if (config.authMode === "litellm" || config.authMode === "accounts") return config.sessionSecret
  if (config.authMode === "proxy") return config.authProxySecret
}

const CHECKPOINT_URL_TTL_SECONDS = 15 * 60
export const CHECKPOINT_URL_TTL_MS = CHECKPOINT_URL_TTL_SECONDS * 1000

function checkpointSignature(key: string, method: string, expires: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["commit-checkpoint-v1", method, key, expires]))
    .digest("hex")
}

/** Remote runners receive access to one checkpoint and one operation for 15 minutes. */
export function signCheckpointUrl(baseUrl: string, key: string, method: "GET" | "PUT", secret: string | undefined, now = Date.now()): string {
  if (!secret || secret.length < 32) throw new Error("Checkpoint signing requires the proxy authentication secret.")
  const expires = String(Math.floor(now / 1000) + CHECKPOINT_URL_TTL_SECONDS)
  const signature = checkpointSignature(key, method, expires, secret)
  return `${baseUrl}/api/internal/checkpoints/${encodeURIComponent(key)}?expires=${expires}&signature=${signature}`
}

export function verifyCheckpointSignature(key: string, method: string, query: unknown, secret: string | undefined, now = Date.now()): boolean {
  if (!secret || secret.length < 32 || !query || typeof query !== "object") return false
  const { expires, signature } = query as Record<string, unknown>
  if (typeof expires !== "string" || !/^\d{1,12}$/.test(expires)
    || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return false
  if (Number(expires) <= Math.floor(now / 1000)) return false
  const expected = checkpointSignature(key, method, expires, secret)
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))
}
