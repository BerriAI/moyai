import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { AppConfig } from "../config.js"
import { checkpointSecret } from "./checkpoint-auth.js"

const localSecret = randomBytes(32)

// The server checks that this exact run is active on every request. The runner
// never receives a user cookie or a credential for the general sessions API.
function runScopedAccess(config: AppConfig, kind: "credentials" | "delegation" | "session-lookup" | "orchestration" | "uploads", runId: string) {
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

export function credentialAccess(config: AppConfig, runId: string) {
  return { token: runScopedAccess(config, "credentials", runId).token }
}

export function validCredentialAccess(config: AppConfig, runId: string, authorization?: string) {
  return validToken(credentialAccess(config, runId).token, authorization)
}

export function uploadToken(config: AppConfig, runId: string) {
  return runScopedAccess(config, "uploads", runId).token
}

export function validUploadAccess(config: AppConfig, runId: string, authorization?: string) {
  return validToken(uploadToken(config, runId), authorization)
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

/** Session CRUD and bot orchestration MCP access, scoped to one active run. */
export function orchestrationAccess(config: AppConfig, runId: string) {
  return runScopedAccess(config, "orchestration", runId)
}

export function validOrchestration(config: AppConfig, runId: string, authorization?: string) {
  return validToken(orchestrationAccess(config, runId).token, authorization)
}

/** Peer bearer token for direct sandbox-to-sandbox ACP calls, fenced by session and writerEpoch. */
export function acpPeerToken(config: AppConfig, sessionId: string, writerEpoch: number): string {
  const secret = checkpointSecret(config) ?? (config.sessionSecret.length >= 32 ? config.sessionSecret : localSecret)
  return createHmac("sha256", secret).update(`moyai-acp-peer-v1:${sessionId}:${writerEpoch}`).digest("base64url")
}
