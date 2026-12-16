import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { AppConfig } from "../config.js"
import { checkpointSecret } from "./checkpoint-auth.js"

const localSecret = randomBytes(32)

// The server checks that this exact run is active on every request. The runner
// never receives a user cookie or a credential for the general sessions API.
function runScopedAccess(config: AppConfig, kind: "delegation" | "session-lookup", runId: string) {
  const secret = checkpointSecret(config) ?? (config.sessionSecret.length >= 32 ? config.sessionSecret : localSecret)
  const token = createHmac("sha256", secret).update(`moyai-${kind}-v1:${runId}`).digest("base64url")
  const url = new URL(`/api/internal/${kind}/${encodeURIComponent(runId)}`, config.internalUrl).toString()
  return { url, token }
}

function validToken(expected: string, authorization?: string) {
  if (!authorization) return false
  const expectedHeader = Buffer.from(`Bearer ${expected}`)
  const supplied = Buffer.from(authorization)
  return expectedHeader.length === supplied.length && timingSafeEqual(expectedHeader, supplied)
}

export function delegationAccess(config: AppConfig, runId: string) {
  return runScopedAccess(config, "delegation", runId)
}

export function validDelegation(config: AppConfig, runId: string, authorization?: string) {
  return validToken(delegationAccess(config, runId).token, authorization)
}

/** Read-only lookup of the session owner's other sessions, scoped to one active run. */
export function sessionLookupAccess(config: AppConfig, runId: string) {
  return runScopedAccess(config, "session-lookup", runId)
}

export function validSessionLookup(config: AppConfig, runId: string, authorization?: string) {
  return validToken(sessionLookupAccess(config, runId).token, authorization)
}
