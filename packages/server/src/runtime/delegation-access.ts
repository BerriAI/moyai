import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { AppConfig } from "../config.js"
import type { CredentialGrant } from "../credentials/grants.js"
import { SecretBox } from "../workspace/messages.js"
import { checkpointSecret } from "./checkpoint-auth.js"
import { RUN_CREDENTIAL_TTL_MS } from "./turn-limits.js"

const localSecret = randomBytes(32)

type InternalMcpGrant = CredentialGrant & { revision?: string; botId?: string | null; repositories?: string[]; handoffOnly?: boolean; localHandoffOnly?: boolean; githubApp?: boolean }

type InternalMcpKind = "knowledge" | "delegation" | "session-lookup" | "orchestration"

function internalMcpBox(config: AppConfig) {
  const secret = checkpointSecret(config) ?? (config.sessionSecret.length >= 32 ? config.sessionSecret : localSecret)
  return new SecretBox(typeof secret === "string" ? secret : secret.toString("base64url"), "moyai-internal-mcp-v1")
}

export function internalMcpAccess(config: AppConfig, kind: InternalMcpKind, binding: Omit<InternalMcpGrant, "expires">) {
  const token = internalMcpBox(config).seal(kind, {
    ...binding, expires: Date.now() + RUN_CREDENTIAL_TTL_MS,
    ...(kind === "delegation" ? { repositories: binding.repositories ?? [] } : {}),
  })
  const url = new URL(`/api/internal/${kind}/${encodeURIComponent(binding.runId)}`, config.internalUrl).toString()
  return { url, token }
}

export function internalMcpGrant(config: AppConfig, kind: InternalMcpKind, runId: string, authorization?: string) {
  if (!authorization?.startsWith("Bearer ")) return
  const grant = internalMcpBox(config).open<InternalMcpGrant>(kind, authorization.slice(7))
  if (grant?.repositories !== undefined && !Array.isArray(grant.repositories)) return
  if (grant?.handoffOnly && grant.repositories?.length !== 0) return
  if (grant?.localHandoffOnly && (kind !== "delegation" || grant.handoffOnly || grant.repositories?.length !== 0)) return
  if (grant?.runId === runId && grant.userId) return grant
}

function validToken(expected: string, authorization?: string) {
  if (!authorization) return false
  const expectedHeader = Buffer.from(`Bearer ${expected}`)
  const supplied = Buffer.from(authorization)
  return expectedHeader.length === supplied.length && timingSafeEqual(expectedHeader, supplied)
}

export function uploadToken(config: AppConfig, runId: string) {
  const secret = checkpointSecret(config) ?? (config.sessionSecret.length >= 32 ? config.sessionSecret : localSecret)
  return createHmac("sha256", secret).update(`moyai-uploads-v1:${runId}`).digest("base64url")
}

export function validUploadAccess(config: AppConfig, runId: string, authorization?: string) {
  return validToken(uploadToken(config, runId), authorization)
}

export function publicationToken(config: AppConfig, runId: string, writerEpoch: number) {
  const secret = checkpointSecret(config) ?? (config.sessionSecret.length >= 32 ? config.sessionSecret : localSecret)
  return createHmac("sha256", secret).update(JSON.stringify(["moyai-publication-v1", runId, writerEpoch])).digest("base64url")
}

export function validPublicationAccess(config: AppConfig, runId: string, writerEpoch: number, authorization?: string) {
  return validToken(publicationToken(config, runId, writerEpoch), authorization)
}

/** Peer bearer token for direct sandbox-to-sandbox ACP calls, fenced by session and writerEpoch. */
export function acpPeerToken(config: AppConfig, sessionId: string, writerEpoch: number, runId: string, principal: string): string {
  const secret = checkpointSecret(config) ?? (config.sessionSecret.length >= 32 ? config.sessionSecret : localSecret)
  return createHmac("sha256", secret).update(JSON.stringify(["moyai-acp-peer-v2", sessionId, writerEpoch, runId, principal])).digest("base64url")
}
