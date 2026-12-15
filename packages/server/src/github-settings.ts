import { hkdfSync, randomBytes, randomUUID } from "node:crypto"
import { z } from "zod"
import { GitHubOAuthSettingsSchema, GitHubSettingsSchema, type GitHubSettings, type GitHubSettingsView } from "@moyai/shared"
import { EncryptedValues } from "./auth/encrypted-values.js"
import { usesVerifiedIdentity } from "./auth/auth.js"
import type { AppConfig } from "./config.js"
import { MemoryStore, type Store } from "./db/store.js"
import { signInEndpoint } from "./gateway/url.js"

export class GitHubAccessError extends Error {
  constructor(message: string, readonly statusCode = 502) {
    super(message)
  }
}

export type OAuthClient = Extract<GitHubSettings, { mode: "oauth" }>
export type InstallationClient = Extract<GitHubSettings, { mode: "app" }>
export interface Configuration { settings: GitHubSettings; revision: string }

// Existing deployments can still use their secrets. An explicit mode pins the
// deployment, otherwise the first admin save supersedes these initial values.
function fromEnvironment(config: AppConfig): Configuration {
  const mode = config.githubAuthMode
  const classic = Boolean(config.githubOAuthClientId || config.githubOAuthClientSecret)
  const clientId = classic ? config.githubOAuthClientId : config.githubUserAppClientId
  const clientSecret = classic ? config.githubOAuthClientSecret : config.githubUserAppClientSecret
  const { githubOrganization: organization, githubAppId: appId, githubAppSlug: appSlug, githubAppPrivateKey: privateKey } = config
  if (mode === "disabled") return { settings: { mode }, revision: "disabled" }
  if (mode === "oauth" || (!mode && (clientId || clientSecret))) {
    if (!clientId?.trim() || !clientSecret?.trim()) throw new GitHubAccessError("Set both GitHub OAuth client credentials.")
    const clientType = classic ? "oauth_app" : "github_app"
    return {
      settings: { mode: "oauth", clientType, clientId: clientId.trim(), clientSecret: clientSecret.trim(), githubMcp: false },
      revision: `env:${clientType}:${clientId.trim()}`,
    }
  }
  if (organization?.trim() && appId?.trim() && appSlug?.trim() && privateKey?.trim()) {
    return { settings: { mode: "app", organization: organization.trim(), appId: appId.trim(), appSlug: appSlug.trim(), privateKey }, revision: `env:app:${appId}` }
  }
  if (mode === "app") throw new GitHubAccessError("Complete the GitHub App installation settings.")
  return { settings: { mode: "disabled" }, revision: "unconfigured" }
}

const settingsKey = "github:settings"
const draftSchema = z.object({
  revision: z.string(),
  settings: GitHubSettingsSchema.or(GitHubOAuthSettingsSchema.extend({ clientSecret: z.literal("") })),
}).strict()

/** Reuse the grant store's per-key lock for settings edits and token rotation.
 * Gateway identity keys start with `litellm-`, GitHub values use `github:`. */
export class GitHubCredentials {
  readonly values: EncryptedValues
  readonly store: Store
  readonly callbackUrl: string
  private readonly setupError: string | null
  private readonly settingsStore: Store

  constructor(private readonly config: AppConfig, store: Store) {
    const verified = usesVerifiedIdentity(config)
    const stableKey = config.sessionSecret.trim().length >= 32
    this.setupError = stableKey ? null : "Set MOYAI_SESSION_SECRET to at least 32 random characters to save GitHub credentials."
    // Keep legacy development connections ephemeral when there is no safe storage key.
    this.settingsStore = verified ? store : new MemoryStore()
    this.store = stableKey ? this.settingsStore : new MemoryStore()
    const secret = stableKey ? config.sessionSecret : randomBytes(32)
    this.values = new EncryptedValues(Buffer.from(hkdfSync("sha256", secret, "moyai-github-v1", config.authMode, 32)))
    this.callbackUrl = new URL("/api/github/oauth/callback", config.publicUrl).href
  }

  private decode(raw: string | null): Configuration {
    if (!raw) return fromEnvironment(this.config)
    const saved = this.values.open<Configuration>(settingsKey, raw)
    if (!saved) throw new GitHubAccessError("Cannot decrypt GitHub settings. Check MOYAI_SESSION_SECRET on all replicas.")
    return saved
  }

  async current(): Promise<Configuration> {
    if (this.config.githubAuthMode) return fromEnvironment(this.config)
    return this.decode(await this.settingsStore.getGatewayGrant(settingsKey))
  }

  async view(): Promise<GitHubSettingsView> {
    const { settings, revision } = await this.current()
    const masked = { ...settings }
    if (masked.mode === "oauth") masked.clientSecret = ""
    if (masked.mode === "app") masked.privateKey = ""
    return {
      revision, settings: masked, callbackUrl: this.callbackUrl, locked: Boolean(this.config.githubAuthMode),
      persistent: Boolean(this.config.databaseUrl), setupError: this.setupError,
    }
  }

  async checkEdit(revision: string) {
    if (this.config.githubAuthMode) throw new GitHubAccessError("GitHub settings are managed by the deployment.", 403)
    if (this.setupError) throw new GitHubAccessError(this.setupError, 400)
    const current = await this.current()
    this.checkRevision(revision, current)
    return current.settings
  }

  async draft(body: unknown): Promise<Configuration> {
    const parsed = draftSchema.safeParse(body)
    if (!parsed.success) throw new GitHubAccessError("Check the required GitHub fields and credentials.", 400)
    const { revision, settings } = parsed.data
    const current = await this.checkEdit(revision)
    if (settings.mode === "oauth") {
      signInEndpoint(this.config.publicUrl, "MOYAI_PUBLIC_URL")
      // The installation link and masked secret belong to this registration only.
      if (current.mode === "oauth" && current.clientType === settings.clientType && current.clientId === settings.clientId) {
        settings.clientSecret ||= current.clientSecret
        settings.appSlug = current.appSlug
      } else {
        delete settings.appSlug
        if (!settings.clientSecret) throw new GitHubAccessError("Enter the client secret for this registration.", 400)
      }
    }
    return { revision, settings }
  }

  private checkRevision(expected: string, current: Configuration) {
    if (current.revision !== expected) throw new GitHubAccessError("GitHub settings changed. Reopen the form and try again.", 409)
  }

  async save({ settings, revision }: Configuration) {
    await this.settingsStore.updateGatewayGrant(settingsKey, async raw => {
      const current = this.decode(raw)
      this.checkRevision(revision, current)
      return this.values.seal(settingsKey, { settings, revision: randomUUID() })
    })
  }
}
