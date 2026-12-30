import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign,
  type KeyObject,
} from "node:crypto"
import { z } from "zod"
import {
  AWS_ROLE_ARN_PATTERN, DEFAULT_WORKLOAD_SUBJECT_KEYS, WORKLOAD_IDENTITY_DENIALS, WORKLOAD_SUBJECT_KEYS, WORKLOAD_TARGET_PROVIDERS,
  type WorkloadIdentityDenial, type WorkloadIdentitySettingsView, type WorkloadIdentityTarget, type WorkloadSubjectKey,
} from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { DirectoryUser, Store } from "../db/store.js"
import { stripTrailingSlashes } from "../gateway/url.js"
import { SecretBox } from "../workspace/messages.js"
import { usesDirectory } from "./auth.js"
import { automationCreator, revokedDelegatedAutomation, turnGrantExpiry, unexpiredGrant } from "../credentials/grants.js"
import { findDirectoryUser } from "./accounts.js"

export { DEFAULT_WORKLOAD_SUBJECT_KEYS, WORKLOAD_SUBJECT_KEYS, type WorkloadSubjectKey }

/** Matches the short-lived tokens cloud providers expect from workload identity federation. */
export const WORKLOAD_TOKEN_TTL_SECONDS = 300

const SETTING_KEY = "workload_identity_signing"
const CONFIG_SETTING_KEY = "workload_identity"
const CAPABILITY_PURPOSE = "workload-identity-turn"
const KEY_CACHE_MS = 60_000
const SETTINGS_CACHE_MS = 10_000

// RFC 7519 audiences are case-sensitive StringOrURI values; printable ASCII without spaces.
const AUDIENCE_PATTERN = /^[\x21-\x7e]+$/

const Target = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  provider: z.enum(WORKLOAD_TARGET_PROVIDERS),
  audience: z.string().trim().min(1).max(512).regex(AUDIENCE_PATTERN, "Audience must be printable ASCII without spaces")
    // Saved targets are echoed into turn prompts as markdown and shell commands.
    .regex(/^[^`']*$/, "Audience cannot contain quotes or backticks"),
  roleArn: z.string().trim().max(2048).optional(),
  region: z.string().trim().max(64).regex(/^[a-z0-9-]*$/).optional(),
  subjectKeys: z.array(z.enum(WORKLOAD_SUBJECT_KEYS)).min(1).max(WORKLOAD_SUBJECT_KEYS.length).optional(),
  teamId: z.string().trim().max(255).nullish(),
  notes: z.string().trim().max(500).optional(),
})

const StoredSettings = z.object({
  enabled: z.boolean(),
  targets: z.array(Target).max(100).default([]),
})
type StoredSettings = z.infer<typeof StoredSettings>

export const WorkloadIdentityInput = z.object({
  enabled: z.boolean(),
  targets: z.array(Target.extend({ id: Target.shape.id.optional() })).max(100),
})
export type WorkloadIdentityInput = z.infer<typeof WorkloadIdentityInput>

export class WorkloadSettingsError extends Error {
  readonly statusCode = 400
}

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
  renews?: true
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

/**
 * Deployment-local OIDC issuer for workload identity federation: every active
 * turn can mint short-lived, audience-scoped identity tokens that cloud
 * providers (AWS STS, GCP WIF, Vault, ...) verify against this deployment's
 * published JWKS and exchange for temporary credentials — no static cloud
 * keys ever enter a sandbox.
 */
export class WorkloadIdentity {
  readonly issuer: string
  /** Why this deployment cannot issue tokens, or null when it can. */
  readonly requirement: string | null
  private readonly box: SecretBox
  private cached?: { keys: SigningKey[]; until: number }
  private loading?: Promise<SigningKey[]>
  private settingsCache?: { stored: { settings: StoredSettings; updatedAt: string } | null; until: number }
  private settingsEpoch = 0

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {
    let requirement: string | null = null
    if (!config.sessionSecret || config.sessionSecret === DEFAULT_SESSION_SECRET || config.sessionSecret.length < 32) {
      requirement = "Workload identity requires MOYAI_SESSION_SECRET with at least 32 characters."
    }
    let issuer = ""
    try {
      issuer = stripTrailingSlashes(config.publicUrl.trim())
      const url = new URL(issuer)
      // AWS and GCP only trust HTTPS issuers; keep localhost available for development.
      if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
        requirement ??= "Workload identity requires an https MOYAI_PUBLIC_URL: cloud providers only trust HTTPS issuers."
      }
    } catch {
      issuer = ""
      requirement ??= "Workload identity requires a valid https MOYAI_PUBLIC_URL."
    }
    this.issuer = issuer
    this.requirement = requirement
    this.box = new SecretBox(config.sessionSecret, "moyai-workload-identity-v1")
  }

  /**
   * Whether tokens may be issued right now. Admin settings win; the
   * MOYAI_WORKLOAD_IDENTITY environment value is the default until an admin
   * saves. Replicas pick up changes within a few seconds.
   */
  async enabled(): Promise<boolean> {
    if (this.requirement) return false
    const stored = await this.settings()
    return stored ? stored.settings.enabled : this.config.workloadIdentity
  }

  async view(): Promise<WorkloadIdentitySettingsView> {
    const stored = await this.settings()
    return {
      // The admin's saved intent, not the effective state: a deployment whose
      // requirements lapsed keeps "enabled" so a target edit cannot silently
      // save it off (enabling over an unmet requirement is still rejected).
      enabled: stored ? stored.settings.enabled : this.config.workloadIdentity,
      requirement: this.requirement,
      issuer: this.issuer,
      discoveryUrl: this.issuer && `${this.issuer}/.well-known/openid-configuration`,
      jwksUrl: this.issuer && `${this.issuer}/.well-known/jwks.json`,
      subjectKeys: WORKLOAD_SUBJECT_KEYS,
      defaultSubjectKeys: DEFAULT_WORKLOAD_SUBJECT_KEYS,
      targets: stored?.settings.targets ?? [],
      updatedAt: stored?.updatedAt ?? null,
    }
  }

  async save(input: WorkloadIdentityInput): Promise<WorkloadIdentitySettingsView> {
    if (input.enabled && this.requirement) throw new WorkloadSettingsError(this.requirement)
    const targets = input.targets.map(target => {
      if (target.provider === "aws" && !AWS_ROLE_ARN_PATTERN.test(target.roleArn ?? "")) {
        throw new WorkloadSettingsError(`Enter a valid IAM role ARN for "${target.name}", like arn:aws:iam::123456789012:role/my-role.`)
      }
      return {
        ...target,
        id: target.id ?? randomUUID(),
        roleArn: target.provider === "aws" ? target.roleArn : undefined,
        region: target.provider === "aws" && target.region ? target.region : undefined,
        teamId: target.teamId || null,
      }
    })
    await this.store.putSetting(CONFIG_SETTING_KEY, { enabled: input.enabled, targets } satisfies StoredSettings)
    this.settingsEpoch += 1
    this.settingsCache = undefined
    return this.view()
  }

  /**
   * The owner's email when its provenance is trusted, so an unverified email
   * can never impersonate its real owner in a token subject. Vouched sources:
   * a password account's email is admin-assigned; in proxy and litellm modes
   * the directory is fed only by the access proxy or the gateway's own user
   * records, which assert emails themselves; SSO rows carry the provider's
   * email_verified state (pre-upgrade rows count as unverified until the
   * person signs in again).
   */
  emailClaim(owner: Pick<DirectoryUser, "email" | "emailVerified" | "passwordHash">): string | undefined {
    const vouched = Boolean(owner.passwordHash) || owner.emailVerified
      || this.config.authMode === "proxy" || this.config.authMode === "litellm"
    return (vouched && owner.email) || undefined
  }

  /**
   * The owner's team as the directory sees it right now, so announced targets
   * match the team claim the token will actually carry. Deployments without a
   * directory keep the session's team.
   */
  async ownerTeamId(userId: string, fallback: string | undefined): Promise<string | undefined> {
    if (!usesDirectory(this.config)) return fallback
    const owner = await findDirectoryUser(this.store, userId)
    return owner && !owner.disabled ? owner.teamId ?? undefined : undefined
  }

  /** The configured targets a session of this team may be told about. */
  async targetsFor(teamId: string | undefined): Promise<WorkloadIdentityTarget[]> {
    const stored = await this.settings()
    if (!stored?.settings.enabled) return []
    return stored.settings.targets.filter(target => !target.teamId || target.teamId === teamId)
  }

  private async settings(): Promise<{ settings: StoredSettings; updatedAt: string } | null> {
    if (this.settingsCache && this.settingsCache.until > this.now()) return this.settingsCache.stored
    const epoch = this.settingsEpoch
    const setting = await this.store.getSetting(CONFIG_SETTING_KEY)
    const parsed = setting ? StoredSettings.safeParse(setting.value) : undefined
    const stored = parsed?.success ? { settings: parsed.data, updatedAt: setting!.updatedAt } : null
    // A read that started before a save must not reinstate the old settings.
    if (epoch === this.settingsEpoch) this.settingsCache = { stored, until: this.now() + SETTINGS_CACHE_MS }
    return stored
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
    const expiry = turnGrantExpiry(this.now())
    return {
      capability: this.box.seal(CAPABILITY_PURPOSE, { ...binding, ...expiry } satisfies SealedTurnGrant),
      expiresAt: expiry.expires,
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
    // An admin turning the feature off cuts off capabilities already inside sandboxes.
    if (!(await this.enabled())) throw new WorkloadTokenDenied("Workload identity token request denied")
    const grant = this.box.open<SealedTurnGrant>(CAPABILITY_PURPOSE, capability)
    if (!grant || !await unexpiredGrant(this.store, grant, this.now())) throw new WorkloadTokenDenied("Workload identity token request denied")
    const run = await this.store.getRun(grant.runId)
    const session = run && await this.store.getSession(run.sessionId)
    // An approval prompt pauses the run without ending the turn; processes in the sandbox still refresh credentials.
    const active = run && ["running", "waiting_approval"].includes(run.status) && !run.finishedAt &&
      run.sessionId === grant.sessionId &&
      run.writerEpoch === grant.writerEpoch && run.sandboxId === grant.sandboxId &&
      session?.writerEpoch === grant.writerEpoch && session.sandboxId === grant.sandboxId &&
      session.userId === grant.userId
    if (!active) throw new WorkloadTokenDenied("Workload identity token request denied")
    // An automation's turn acts for its creator, rechecked on every token.
    if (run.initiatorSource === "automation" && !await automationCreator(this.store, run, session)) {
      throw new WorkloadTokenDenied("Workload identity token request denied")
    }
    // A marked delegated child's tokens act for the automation creator too,
    // so the stored automation and creator are rechecked on every token:
    // deleting the automation stops the child minting cloud identity tokens.
    if (await revokedDelegatedAutomation(this.store, run, session)) {
      throw new WorkloadTokenDenied("Workload identity token request denied")
    }
    let binding: WorkloadTurnBinding = grant
    if (usesDirectory(this.config)) {
      // Claims follow the directory's current state, so removing someone's team
      // or disabling them takes effect on the next token, not the next session.
      const owner = await findDirectoryUser(this.store, grant.userId)
      if (!owner || owner.disabled) throw new WorkloadTokenDenied("Workload identity token request denied")
      // Sessions can be keyed by a sign-in grant id; claims use the stable
      // directory id so trust policies and audit logs see one id per person.
      binding = {
        ...grant, userId: owner.id,
        userEmail: this.emailClaim(owner),
        teamId: owner.teamId ?? undefined,
      }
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

export function createWorkloadIdentity(config: AppConfig, store: Store, now?: () => number): WorkloadIdentity {
  const identity = new WorkloadIdentity(config, store, now)
  // Opting in through the environment on a deployment that cannot meet the
  // requirements is a misconfiguration worth failing fast on at startup.
  if (config.workloadIdentity && identity.requirement) throw new Error(identity.requirement)
  return identity
}

/** Single-quotes a value for POSIX shells; the audience charset otherwise allows shell syntax. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** Admin-entered text goes into markdown next to code spans; keep it to one plain line. */
function plain(value: string): string {
  return value.replace(/[`\r\n]/g, " ").replace(/ {2,}/g, " ").trim()
}

/**
 * Announced to the agent at the start of every turn, so cloud access works
 * without anyone writing role ARNs into prompts by hand.
 */
export function workloadAccessPrompt(targets: readonly WorkloadIdentityTarget[], denial?: WorkloadIdentityDenial): string | undefined {
  if (!targets.length) return undefined
  const lines = targets.map(target => {
    const notes = target.notes ? ` ${plain(target.notes)}` : ""
    const subjectKeys = target.subjectKeys?.length ? ` --subject-keys '${target.subjectKeys.join(" ")}'` : ""
    if (target.provider === "aws") {
      const role = `- ${plain(target.name)}: AWS role ${target.roleArn}${target.region ? ` (${target.region})` : ""}.${notes}`
      if (denial) return role
      const flags = [`--role-arn ${target.roleArn}`, target.region && `--region ${target.region}`,
        target.audience !== "sts.amazonaws.com" && `--audience ${shellQuote(target.audience)}`]
        .filter(Boolean).join(" ") + subjectKeys
      return `${role} For the target you need, add a named profile (for example, \`[profile moyai-cloud]\`) to \`~/.aws/config\` with \`credential_process = moyai-oidc aws-credential-process ${flags}\` on the next line. Use \`--profile moyai-cloud\` in AWS CLI commands. Do not print the credential process output.`
    }
    const kind = target.provider === "gcp" ? "Google Cloud workload identity federation"
      : target.provider === "vault" ? "HashiCorp Vault JWT auth" : "OIDC federation"
    const provider = `- ${plain(target.name)}: ${kind}, audience "${plain(target.audience)}".${notes}`
    return denial ? provider : `${provider} Mint an identity token with \`moyai-oidc token --audience ${shellQuote(target.audience)}${subjectKeys}\`.`
  })
  return [
    "## Cloud access",
    denial
      ? `${WORKLOAD_IDENTITY_DENIALS[denial]} Do not try to use the configured cloud access targets below in this turn:`
      : "Use the configured cloud access targets below when the task needs them. The `moyai-oidc` CLI is on PATH and exchanges the active turn's grant for short-lived identity tokens. Providers exchange these tokens for temporary credentials. Do not display tokens or credentials.",
    ...lines,
  ].join("\n")
}
