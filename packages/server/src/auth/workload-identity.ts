import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign,
  type KeyObject,
} from "node:crypto"
import { z } from "zod"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { stripTrailingSlashes } from "../gateway/url.js"
import { SecretBox } from "../workspace/messages.js"
import { usesDirectory } from "./auth.js"
import { findDirectoryUser } from "./accounts.js"

/** Matches the short-lived tokens cloud providers expect from workload identity federation. */
export const WORKLOAD_TOKEN_TTL_SECONDS = 300

export const WORKLOAD_SUBJECT_KEYS = ["user_id", "user_email", "team_id", "session_id"] as const
export type WorkloadSubjectKey = (typeof WORKLOAD_SUBJECT_KEYS)[number]
export const DEFAULT_WORKLOAD_SUBJECT_KEYS: readonly WorkloadSubjectKey[] = ["user_id"]

const SETTING_KEY = "workload_identity_signing"
const CAPABILITY_PURPOSE = "workload-identity-turn"
const KEY_CACHE_MS = 60_000

const StoredKeys = z.object({
  keys: z.array(z.object({
    kid: z.string().min(1),
    key: z.string().min(1),
    createdAt: z.string(),
  })).min(1),
})

export interface WorkloadTurnBinding {
  sessionId: string
  runId: string
  userId: string
  writerEpoch: number
  sandboxId: string
  userEmail?: string
  teamId?: string
}

interface SealedTurnGrant extends WorkloadTurnBinding {
  expires: number
}

interface SigningKey {
  kid: string
  privateKey: KeyObject
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url")
}

function keyId(privateKey: KeyObject): string {
  const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" })
  return createHash("sha256").update(spki).digest("base64url").slice(0, 16)
}

export class WorkloadTokenDenied extends Error {
  constructor(message: string, readonly statusCode = 403) { super(message) }
}

export function workloadIdentityEnabled(config: AppConfig): boolean {
  return config.workloadIdentity
}

/**
 * Deployment-local OIDC issuer for workload identity federation: every active
 * turn can mint short-lived, audience-scoped identity tokens that cloud
 * providers (AWS STS, GCP WIF, Vault, ...) verify against this deployment's
 * published JWKS and exchange for temporary credentials — no static cloud
 * keys ever enter a sandbox.
 */
export class WorkloadIdentity {
  readonly issuer: string
  private readonly box: SecretBox
  private cached?: { keys: SigningKey[]; until: number }
  private loading?: Promise<SigningKey[]>

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {
    if (!config.sessionSecret || config.sessionSecret === DEFAULT_SESSION_SECRET || config.sessionSecret.length < 32) {
      throw new Error("MOYAI_WORKLOAD_IDENTITY requires MOYAI_SESSION_SECRET with at least 32 characters.")
    }
    const issuer = stripTrailingSlashes(config.publicUrl.trim())
    const url = new URL(issuer)
    // AWS and GCP only trust HTTPS issuers; keep localhost available for development.
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      throw new Error("MOYAI_WORKLOAD_IDENTITY requires an https MOYAI_PUBLIC_URL: cloud providers only trust HTTPS issuers.")
    }
    this.issuer = issuer
    this.box = new SecretBox(config.sessionSecret, "moyai-workload-identity-v1")
  }

  discovery(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      jwks_uri: `${this.issuer}/.well-known/jwks.json`,
      response_types_supported: ["id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      claims_supported: ["iss", "sub", "aud", "exp", "iat", "nbf", "jti", ...WORKLOAD_SUBJECT_KEYS, "run_id"],
      scopes_supported: ["openid"],
    }
  }

  async jwks(): Promise<{ keys: Record<string, unknown>[] }> {
    const keys = await this.signingKeys()
    return {
      keys: keys.map(({ kid, privateKey }) => ({
        ...createPublicKey(privateKey).export({ format: "jwk" }),
        kid,
        use: "sig",
        alg: "RS256",
      })),
    }
  }

  /** Seals a redemption capability for one turn; it stops working when the run ends. */
  turnGrant(binding: WorkloadTurnBinding): { capability: string; expiresAt: number } {
    const expires = this.now() + RUN_CREDENTIAL_TTL_MS
    return {
      capability: this.box.seal(CAPABILITY_PURPOSE, { ...binding, expires } satisfies SealedTurnGrant),
      expiresAt: expires,
    }
  }

  /**
   * Redeems a turn capability for a signed identity token. The capability only
   * works while its exact run is still the active writer of its session.
   */
  async issueTurnToken(
    capability: string,
    audience: string,
    subjectKeys?: readonly WorkloadSubjectKey[],
  ): Promise<{ token: string; expiresAt: number; claims: Record<string, unknown> }> {
    const grant = this.box.open<SealedTurnGrant>(CAPABILITY_PURPOSE, capability)
    if (!grant || grant.expires <= this.now()) throw new WorkloadTokenDenied("Workload identity token request denied")
    const run = await this.store.getRun(grant.runId)
    const session = run && await this.store.getSession(run.sessionId)
    // An approval prompt pauses the run without ending the turn; processes in the sandbox still refresh credentials.
    const active = run && ["running", "waiting_approval"].includes(run.status) && !run.finishedAt &&
      run.sessionId === grant.sessionId &&
      run.writerEpoch === grant.writerEpoch && run.sandboxId === grant.sandboxId &&
      session?.writerEpoch === grant.writerEpoch && session.sandboxId === grant.sandboxId &&
      session.userId === grant.userId
    if (!active) throw new WorkloadTokenDenied("Workload identity token request denied")
    let binding: WorkloadTurnBinding = grant
    if (usesDirectory(this.config)) {
      // Claims follow the directory's current state, so removing someone's team
      // or disabling them takes effect on the next token, not the next session.
      const owner = await findDirectoryUser(this.store, grant.userId)
      if (!owner || owner.disabled) throw new WorkloadTokenDenied("Workload identity token request denied")
      binding = { ...grant, userEmail: owner.email || undefined, teamId: owner.teamId ?? undefined }
    }
    return this.mint(binding, audience, subjectKeys ?? DEFAULT_WORKLOAD_SUBJECT_KEYS)
  }

  async mint(
    binding: WorkloadTurnBinding,
    audience: string,
    subjectKeys: readonly WorkloadSubjectKey[],
  ): Promise<{ token: string; expiresAt: number; claims: Record<string, unknown> }> {
    const identity: Record<WorkloadSubjectKey, string | undefined> = {
      user_id: binding.userId,
      user_email: binding.userEmail,
      team_id: binding.teamId,
      session_id: binding.sessionId,
    }
    const subject = subjectKeys.map(key => {
      const value = identity[key]
      if (!value) throw new WorkloadTokenDenied(`This session has no "${key}" identity claim for the token subject.`, 400)
      // Pairs are space-joined, so a value with whitespace (or other non-printable
      // characters) could impersonate a different claim combination in trust policies.
      if (!/^[\x21-\x7e]+$/.test(value)) {
        throw new WorkloadTokenDenied(`The "${key}" identity claim contains characters that cannot form a token subject.`, 400)
      }
      return `${key}:${value}`
    }).join(" ")
    const [{ kid, privateKey }] = await this.signingKeys()
    const issuedAt = Math.floor(this.now() / 1000)
    const claims: Record<string, unknown> = {
      iss: this.issuer,
      sub: subject,
      aud: audience,
      iat: issuedAt,
      nbf: issuedAt,
      exp: issuedAt + WORKLOAD_TOKEN_TTL_SECONDS,
      jti: randomUUID(),
      run_id: binding.runId,
      ...Object.fromEntries(Object.entries(identity).filter(([, value]) => value)),
    }
    const signingInput = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))}.${base64url(JSON.stringify(claims))}`
    const signature = sign("sha256", Buffer.from(signingInput), privateKey)
    return {
      token: `${signingInput}.${signature.toString("base64url")}`,
      expiresAt: (issuedAt + WORKLOAD_TOKEN_TTL_SECONDS) * 1000,
      claims,
    }
  }

  /** Deployment signing keys: generated once, encrypted at rest, newest first. */
  private async signingKeys(): Promise<SigningKey[]> {
    if (this.cached && this.cached.until > this.now()) return this.cached.keys
    this.loading ??= this.loadKeys().finally(() => { this.loading = undefined })
    return this.loading
  }

  private async loadKeys(): Promise<SigningKey[]> {
    let setting = await this.store.getSetting(SETTING_KEY)
    if (!setting) {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
      // Insert-if-missing: when replicas race on first use, every one of them
      // signs with the single stored winner, never its own losing candidate.
      setting = await this.store.initSetting(SETTING_KEY, {
        keys: [{
          kid: keyId(privateKey),
          key: this.box.seal("signing-key", { pem }),
          createdAt: new Date(this.now()).toISOString(),
        }],
      })
    }
    const keys = this.parseStored(setting.value)
    this.cached = { keys, until: this.now() + KEY_CACHE_MS }
    return keys
  }

  private parseStored(value: Record<string, unknown>): SigningKey[] {
    const parsed = StoredKeys.safeParse(value)
    if (!parsed.success) throw new Error("Stored workload identity signing keys are invalid. Remove the workload_identity_signing setting to generate new keys.")
    return parsed.data.keys.map(({ kid, key }) => {
      const opened = this.box.open<{ pem: string }>("signing-key", key)
      if (!opened) {
        throw new Error("Workload identity signing keys could not be decrypted. They are sealed with MOYAI_SESSION_SECRET; restore the secret or remove the workload_identity_signing setting to generate new keys.")
      }
      return { kid, privateKey: createPrivateKey(opened.pem) }
    })
  }
}

export function createWorkloadIdentity(config: AppConfig, store: Store, now?: () => number): WorkloadIdentity | undefined {
  if (!workloadIdentityEnabled(config)) return undefined
  return new WorkloadIdentity(config, store, now)
}
