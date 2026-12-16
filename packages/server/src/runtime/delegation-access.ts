import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { AppConfig } from "../config.js"
import { checkpointSecret } from "./checkpoint-auth.js"

const localSecret = randomBytes(32)

// The server checks that this exact run is active on every request. The runner
// never receives a user cookie or a credential for the general sessions API.
export function delegationAccess(config: AppConfig, runId: string) {
  const secret = checkpointSecret(config) ?? (config.sessionSecret.length >= 32 ? config.sessionSecret : localSecret)
  const token = createHmac("sha256", secret).update(`moyai-delegation-v1:${runId}`).digest("base64url")
  const url = new URL(`/api/internal/delegation/${encodeURIComponent(runId)}`, config.internalUrl ?? config.publicUrl).toString()
  return { url, token }
}

export function validDelegation(config: AppConfig, runId: string, authorization?: string) {
  if (!authorization) return false
  const expected = Buffer.from(`Bearer ${delegationAccess(config, runId).token}`)
  const supplied = Buffer.from(authorization)
  return expected.length === supplied.length && timingSafeEqual(expected, supplied)
}
