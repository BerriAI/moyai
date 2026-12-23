import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID, scryptSync } from "node:crypto"
import { z } from "zod"
import type { EntraAppDetails, SsoSettingsView } from "@moyai/shared"
import type { AppConfig, SsoSeed } from "../config.js"
import type { Store } from "../db/store.js"
import { signInEndpoint } from "../gateway/url.js"
import { DEFAULT_SCOPES, DEFAULT_TEAM_CLAIM, OidcLogin } from "./oidc.js"
import { AccountError, SSO_SETTING_KEY } from "./accounts.js"
import type { GatewaySettings } from "../gateway/settings.js"

const SETTING_KEY = SSO_SETTING_KEY
const SEED_KEY = "sso_seed"
/** Written when SSO is turned off, which deletes the settings and their timestamp. */
const CLEARED_KEY = "sso_cleared"

/** Identifies a set of deployment values without depending on the session secret or revealing the client secret. */
function seedFingerprint({ clientSecret, ...values }: SsoSeed, salt = randomBytes(16).toString("base64url")) {
  return {
    values: createHash("sha256").update(JSON.stringify(values)).digest("base64url"),
    salt,
    secret: scryptSync(clientSecret ?? "", salt, 32).toString("base64url"),
  }
}

function sameSeed(stored: unknown, input: SsoSeed): boolean {
  const parsed = z.object({ values: z.string(), salt: z.string(), secret: z.string() }).safeParse(stored)
  if (!parsed.success) return false
  const current = seedFingerprint(input, parsed.data.salt)
  return current.values === parsed.data.values && current.secret === parsed.data.secret
}
const CACHE_MS = 10_000

const StoredSso = z.object({
  issuer: z.string(),
  clientId: z.string(),
  clientSecret: z.string().nullable(),
  scopes: z.string(),
  teamClaim: z.string(),
  audience: z.string().nullable(),
  connectionId: z.string().optional(),
  entra: z.object({
    assignUrl: z.string(),
    secretExpiresAt: z.string().optional(),
    api: z.object({ assignUrl: z.string(), environment: z.string() }).optional(),
  }).optional(),
})
type StoredSso = z.infer<typeof StoredSso>

/** Admins who only sign in through the current identity provider would be locked out. */
async function hasPasswordAdmin(store: Store) {
  return (await store.listUsers()).some(user => user.role === "admin" && !user.disabled && user.passwordHash)
}

async function requirePasswordAdmin(store: Store, message: string) {
  if (!(await hasPasswordAdmin(store))) throw new AccountError(message, 409)
}

function parseStored(value: unknown): StoredSso | null {
  const parsed = StoredSso.safeParse(value)
  return parsed.success ? parsed.data : null
}

export const SsoInput = z.object({
  issuer: z.string().trim().min(1).max(2048),
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().max(4096).optional(),
  scopes: z.string().trim().max(1024).optional(),
  teamClaim: z.string().trim().max(256).optional(),
  audience: z.string().trim().max(2048).optional(),
  removeClientSecret: z.boolean().optional(),
})
export type SsoInput = z.infer<typeof SsoInput>

/** A save by automatic Entra setup, which must not land after the admin leaves or changes SSO another way. */
export interface EntraSave {
  details: EntraAppDetails
  /** `SsoConfiguration.revision()` when setup started. */
  revision: string
  signal: AbortSignal
}

/** OIDC sign-in configured by an admin in Settings. The client secret is encrypted at rest. */
export class SsoConfiguration {
  private readonly key: Buffer
  private cached?: { login: OidcLogin | null; revision: string | null; gatewayRevision?: string; until: number }

  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly gateway?: GatewaySettings) {
    this.key = Buffer.from(hkdfSync("sha256", config.sessionSecret, "moyai-settings-v1", SETTING_KEY, 32))
  }

  get callbackUrl(): string {
    return `${signInEndpoint(this.config.publicUrl, "MOYAI_PUBLIC_URL")}/auth/oidc/callback`
  }

  /** The active client. Replicas pick up saved changes within a few seconds. */
  async login(): Promise<OidcLogin | null> {
    const connection = await this.gateway?.current()
    const gatewayRevision = connection?.revision
    if (this.cached && this.cached.gatewayRevision === gatewayRevision && this.cached.until > Date.now()) return this.cached.login
    const stored = await this.store.getSetting(SETTING_KEY)
    const revision = stored?.updatedAt ?? null
    if (this.cached && this.cached.revision === revision && this.cached.gatewayRevision === gatewayRevision) {
      this.cached.until = Date.now() + CACHE_MS
      return this.cached.login
    }
    const login = stored ? this.restore(stored.value, connection) : null
    this.cached = { login, revision, gatewayRevision, until: Date.now() + CACHE_MS }
    return login
  }

  /** Changes whenever SSO is saved or turned off. */
  async revision(store = this.store): Promise<string> {
    const [saved, cleared] = await Promise.all([store.getSetting(SETTING_KEY), store.getSetting(CLEARED_KEY)])
    return `${saved?.updatedAt ?? ""}/${cleared?.updatedAt ?? ""}`
  }

  async view(): Promise<SsoSettingsView> {
    const stored = await this.store.getSetting(SETTING_KEY)
    const settings = stored ? parseStored(stored.value) : null
    return {
      configured: Boolean(settings),
      issuer: settings?.issuer ?? "",
      clientId: settings?.clientId ?? "",
      hasClientSecret: Boolean(settings && this.readSecret(settings.clientSecret)),
      scopes: settings?.scopes ?? DEFAULT_SCOPES,
      teamClaim: settings?.teamClaim ?? DEFAULT_TEAM_CLAIM,
      audience: settings?.audience ?? "",
      callbackUrl: this.callbackUrl,
      updatedAt: stored?.updatedAt ?? null,
      entra: settings?.entra,
    }
  }

  async save(input: SsoInput, setup?: EntraSave): Promise<SsoSettingsView> {
    const stored = await this.store.getSetting(SETTING_KEY)
    const previous = stored ? parseStored(stored.value) : null
    let issuer: string
    try {
      issuer = signInEndpoint(input.issuer, "Issuer URL")
    } catch {
      throw new AccountError("Enter the issuer as an HTTPS URL, for example https://example.okta.com.", 400)
    }
    const replacesIssuer = Boolean(previous && previous.issuer !== issuer)
    const switchMessage = "Add an admin who signs in with a password before switching identity providers."
    if (replacesIssuer) await requirePasswordAdmin(this.store, switchMessage)
    const sameClient = previous?.issuer === issuer && previous.clientId === input.clientId
    const clientSecret = input.clientSecret?.trim()
      ? input.clientSecret.trim()
      : sameClient && !input.removeClientSecret ? this.readSecret(previous.clientSecret) : null
    const scopes = input.scopes || DEFAULT_SCOPES
    const kept = sameClient ? previous.entra : undefined
    const settings = {
      issuer,
      clientId: input.clientId,
      clientSecret,
      scopes,
      teamClaim: input.teamClaim || DEFAULT_TEAM_CLAIM,
      audience: input.audience || null,
      connectionId: sameClient && previous.connectionId ? previous.connectionId : randomUUID(),
      entra: setup?.details ?? (kept && {
        ...kept,
        secretExpiresAt: input.clientSecret?.trim() || input.removeClientSecret ? undefined : kept.secretExpiresAt,
        api: scopes === previous?.scopes ? kept.api : undefined,
      }),
    }
    try {
      await this.build(settings).check()
    } catch {
      throw new AccountError("Moyai could not read OpenID Connect discovery from this issuer. Check the tenant ID or issuer URL.", 400)
    }
    await this.store.withDirectoryLock(async store => {
      if (replacesIssuer) await requirePasswordAdmin(store, switchMessage)
      if (setup) {
        if (await this.revision(store) !== setup.revision) throw new AccountError("Single sign-on changed while Entra was connecting. Check the current settings, then try again.", 409)
        if (setup.signal.aborted) throw new AccountError("Entra setup was cancelled.", 409)
      }
      await store.putSetting(SETTING_KEY, { ...settings, clientSecret: this.encrypt(clientSecret) } satisfies StoredSso)
    })
    this.cached = undefined
    return this.view()
  }

  /**
   * Applies the deployment's SSO settings once per distinct set of values, so edits made in Settings (including
   * turning SSO off) stand until the deployment's values change. Settings whose issuer fails discovery are not
   * saved, which leaves first-run setup open and lets a corrected value apply on the next start. Like Settings,
   * switching to another issuer needs an admin who signs in with a password. Saved settings that can no longer be
   * read, for example after the session secret changes, are replaced.
   */
  async seed(input: SsoSeed): Promise<"applied" | "unchanged" | "unreachable" | "needs-password-admin"> {
    const seeded = async (store: Store) => {
      if (!sameSeed((await store.getSetting(SEED_KEY))?.value, input)) return false
      const saved = await store.getSetting(SETTING_KEY)
      return !saved || Boolean(this.restore(saved.value))
    }
    if (await seeded(this.store)) return "unchanged"
    const settings = {
      issuer: input.issuer,
      clientId: input.clientId,
      clientSecret: input.clientSecret ?? null,
      scopes: input.scopes || DEFAULT_SCOPES,
      teamClaim: input.teamClaim || DEFAULT_TEAM_CLAIM,
      audience: input.audience || null,
      connectionId: randomUUID(),
    }
    try {
      await this.build(settings).check()
    } catch {
      return "unreachable"
    }
    const result = await this.store.withDirectoryLock(async store => {
      if (await seeded(store)) return "unchanged" as const
      const previous = parseStored((await store.getSetting(SETTING_KEY))?.value)
      if (previous && previous.issuer !== settings.issuer && !(await hasPasswordAdmin(store))) return "needs-password-admin" as const
      const sameClient = previous?.issuer === settings.issuer && previous.clientId === settings.clientId
      await store.putSetting(SETTING_KEY, {
        ...settings,
        clientSecret: this.encrypt(settings.clientSecret),
        connectionId: sameClient && previous.connectionId ? previous.connectionId : settings.connectionId,
      } satisfies StoredSso)
      await store.putSetting(SEED_KEY, seedFingerprint(input))
      return "applied" as const
    })
    this.cached = undefined
    return result
  }

  /** Admins who only sign in with SSO would be locked out, so a password admin must remain. */
  async clear(): Promise<SsoSettingsView> {
    await this.store.withDirectoryLock(async store => {
      await requirePasswordAdmin(store, "Add an admin who signs in with a password before turning off single sign-on.")
      await store.putSetting(SETTING_KEY, null)
      await store.putSetting(CLEARED_KEY, {})
    })
    this.cached = undefined
    return this.view()
  }

  /** Whether people can sign in with the settings saved in `store`, read without the cache. */
  async signInAvailable(store: Store): Promise<boolean> {
    const stored = await store.getSetting(SETTING_KEY)
    return Boolean(stored && this.restore(stored.value))
  }

  /** Unreadable settings (for example after the session secret changes) turn SSO off until an admin saves them again. */
  private restore(value: unknown, connection?: Awaited<ReturnType<GatewaySettings["current"]>>): OidcLogin | null {
    const settings = parseStored(value)
    try {
      return settings ? this.build({ ...settings, clientSecret: this.decrypt(settings.clientSecret) }, connection) : null
    } catch {
      return null
    }
  }

  private readSecret(value: string | null): string | null {
    try {
      return this.decrypt(value)
    } catch {
      return null
    }
  }

  private build(
    settings: Omit<StoredSso, "clientSecret"> & { clientSecret: string | null },
    connection?: Awaited<ReturnType<GatewaySettings["current"]>>,
  ): OidcLogin {
    return new OidcLogin({
      ...settings,
      publicUrl: this.config.publicUrl,
      sessionSecret: this.config.sessionSecret,
      litellmApiUrl: this.gateway ? (connection?.method === "token-exchange" ? connection.url : undefined) : this.config.litellmApiUrl,
      gatewayRevision: connection?.revision,
    }, this.store)
  }

  private encrypt(value: string | null): string | null {
    if (!value) return null
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")
  }

  private decrypt(value: string | null): string | null {
    if (!value) return null
    const data = Buffer.from(value, "base64url")
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12))
    decipher.setAuthTag(data.subarray(12, 28))
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")
  }
}
