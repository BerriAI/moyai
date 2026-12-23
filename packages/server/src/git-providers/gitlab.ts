import { z } from "zod"
import type { OpenSessionPullRequest } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
// Load github.ts before github-connections.ts: that is the order the server uses, and the reverse hits an existing cycle.
import { GitHubAccessError as GitAccessError, withMoyaiPrAttribution } from "../github.js"
import { githubDeploymentSecret, needsTokenRefresh } from "../github-connections.js"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import { equalSecret } from "./secret.js"
import { SecretBox } from "../workspace/messages.js"
import { changeGitLabMergeRequest, gitlabMergeRequestDetails, type GitLabClient } from "./gitlab-merge-request.js"
import { repoKey, validRepoPath } from "./registry.js"
import type {
  AccountFacet, ChangeDetails, ChangeFacet, ChangeRef, CredentialFacet, GitAccountStatus, GitEvent, GitProvider,
  GitProviderAdminInput, GitProviderAdminView, GitRepository, ProviderAdminFacet, RepoRef, RepositoryFacet,
  WebhookFacet, WebhookHeaders, WriteMode,
} from "./types.js"

export const GITLAB_CALLBACK_PATH = "/api/gitlab/oauth/callback"
const STATE_TTL_MS = 10 * 60_000
const DEVELOPER_ACCESS = 30
// Project listing runs during turn setup, so a slow or unreachable GitLab must not hold up a turn.
const REQUEST_TIMEOUT_MS = 10_000
const MAX_PROJECT_PAGES = 20
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)

type Link = { token: string; refreshToken?: string; expires?: number; username: string; gitlabUserId: number; origin?: string; clientId?: string }
type State = { userId: string; origin: string; expires: number }
type StoredSettings = { url: string; clientId?: string; clientSecret?: string; botToken?: string; webhookSecret?: string }

const settingsKey = "workspace:gitlab:settings"
const linkKey = (userId: string) => `workspace:gitlab:link:${userId}`
const loginKey = (login: string) => `workspace:gitlab:login:${login.toLowerCase()}`

export function normalizeGitLabUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try { parsed = new URL(trimmed) } catch {
    throw new GitAccessError("Enter the https:// root of your GitLab instance, such as https://gitlab.com.", 400)
  }
  if (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new GitAccessError("GitLab URL must be the https:// root of the instance, such as https://gitlab.example.com. Plain HTTP and relative URL roots are not supported.", 400)
  }
  return parsed.origin
}

const TokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive().optional(),
})
const UserResponse = z.object({ id: z.number().int(), username: z.string().min(1) })
type Account = z.infer<typeof UserResponse>
const access = z.object({ access_level: z.number().int() }).nullable().optional()
const ProjectResponse = z.object({
  id: z.number().int(),
  path: z.string(),
  path_with_namespace: z.string(),
  description: z.string().nullable().optional(),
  web_url: z.string().url(),
  http_url_to_repo: z.string().url(),
  default_branch: z.string().nullable().optional(),
  visibility: z.string().optional(),
  archived: z.boolean().default(false),
  permissions: z.object({ project_access: access, group_access: access }).nullable().optional(),
})
type Project = z.infer<typeof ProjectResponse>
const MergeRequestResponse = z.object({
  iid: z.number().int().positive(),
  state: z.string(),
  web_url: z.string().url(),
  target_branch: z.string(),
  sha: sha.nullable(),
  draft: z.boolean().optional(),
  source_project_id: z.number().int().nullable(),
  target_project_id: z.number().int(),
  detailed_merge_status: z.string().optional(),
  merge_status: z.string().optional(),
})

const MergeRequestHook = z.object({
  object_kind: z.literal("merge_request"),
  project: z.object({ path_with_namespace: z.string().min(1) }),
  object_attributes: z.object({
    iid: z.number().int().positive(),
    action: z.string().optional(),
    oldrev: z.string().optional(),
    last_commit: z.object({ id: z.string().min(1) }).nullable().optional(),
  }),
})
const NoteHook = z.object({
  object_kind: z.literal("note"),
  user: z.object({ username: z.string().min(1) }),
  project: z.object({ path_with_namespace: z.string().min(1) }),
  object_attributes: z.object({
    note: z.string().default(""),
    noteable_type: z.string(),
    commit_id: z.string().nullable().optional(),
    system: z.boolean().optional(),
    action: z.string().optional(),
  }),
  merge_request: z.object({ iid: z.number().int().positive(), last_commit: z.object({ id: z.string() }).nullable().optional() }).optional(),
})
const PipelineHook = z.object({
  object_kind: z.literal("pipeline"),
  project: z.object({ path_with_namespace: z.string().min(1) }),
  object_attributes: z.object({ status: z.string(), sha: z.string().min(1), name: z.string().nullable().optional() }),
  merge_request: z.object({ iid: z.number().int().positive() }).nullable().optional(),
})
const JobHook = z.object({
  object_kind: z.literal("build"),
  sha: z.string().min(1),
  build_name: z.string().min(1),
  build_status: z.string(),
  project_name: z.string().optional(),
  project: z.object({ path_with_namespace: z.string().min(1) }).optional(),
})

// GitLab pipeline/job statuses that are final, mapped to the GitHub-style conclusions watches already report.
const FINAL_STATUS: Record<string, string> = { success: "success", failed: "failure", canceled: "cancelled", skipped: "skipped" }

function normalizeGitLabHook(host: string, payload: Record<string, unknown>): GitEvent[] {
  const repo = (path: string): RepoRef => ({ provider: "gitlab", host, path })
  switch (payload.object_kind) {
    case "merge_request": {
      const parsed = MergeRequestHook.safeParse(payload)
      if (!parsed.success) return []
      const { object_attributes: mr, project } = parsed.data
      const ref = { repo: repo(project.path_with_namespace), number: mr.iid }
      const headSha = mr.last_commit?.id ?? ""
      if (mr.action === "merge") return [{ type: "change.closed", ref, headSha, merged: true }]
      if (mr.action === "close") return [{ type: "change.closed", ref, headSha, merged: false }]
      if (mr.action === "reopen" && headSha) return [{ type: "change.updated", ref, headSha, action: "reopened" }]
      // GitLab only sets oldrev on updates that pushed new commits.
      if (mr.action === "update" && mr.oldrev && headSha) return [{ type: "change.updated", ref, headSha, action: "synchronize" }]
      return []
    }
    case "note": {
      const parsed = NoteHook.safeParse(payload)
      if (!parsed.success) return []
      const { object_attributes: note, merge_request, user, project } = parsed.data
      if (note.noteable_type !== "MergeRequest" || !merge_request || note.system || !note.note.trim()
        || (note.action && note.action !== "create")) return []
      return [{
        type: "change.comment", ref: { repo: repo(project.path_with_namespace), number: merge_request.iid },
        author: user.username, body: note.note, commitSha: note.commit_id ?? undefined,
        // GitLab only delivers notes to project hooks from people who can see the MR. Moyai still
        // requires the author to be a linked Moyai user before anything wakes.
        trusted: true,
      }]
    }
    case "pipeline": {
      const parsed = PipelineHook.safeParse(payload)
      const conclusion = parsed.success ? FINAL_STATUS[parsed.data.object_attributes.status] : undefined
      if (!parsed.success || !conclusion) return []
      const { object_attributes: pipeline, merge_request, project } = parsed.data
      return [{
        type: "checks.completed", repo: repo(project.path_with_namespace), headSha: pipeline.sha, conclusion,
        name: pipeline.name || "GitLab pipeline", changes: merge_request ? [merge_request.iid] : [],
      }]
    }
    case "build": {
      const parsed = JobHook.safeParse(payload)
      const conclusion = parsed.success ? FINAL_STATUS[parsed.data.build_status] : undefined
      if (!parsed.success || !conclusion || !parsed.data.project) return []
      return [{
        type: "checks.completed", repo: repo(parsed.data.project.path_with_namespace), headSha: parsed.data.sha, conclusion,
        name: parsed.data.build_name, checkName: parsed.data.build_name, changes: [],
      }]
    }
    default:
      return []
  }
}

/** Webhook translation for one GitLab host. */
export function gitlabWebhooks(host: string): WebhookFacet & { normalize(event: string, payload: Record<string, unknown>): GitEvent[] }
export function gitlabWebhooks(host: () => Promise<string | null>): WebhookFacet
export function gitlabWebhooks(host: string | (() => Promise<string | null>)): WebhookFacet {
  const header = (headers: WebhookHeaders, name: string) => {
    const value = headers[name]
    return typeof value === "string" && value ? value : undefined
  }
  return {
    path: "/hooks/gitlab",
    // GitLab sends the configured secret verbatim instead of signing the body.
    verify: (headers, _rawBody, secret) => {
      const token = header(headers, "x-gitlab-token")
      return !!token && equalSecret(token, secret)
    },
    eventName: headers => header(headers, "x-gitlab-event"),
    deliveryId: headers => header(headers, "x-gitlab-event-uuid") ?? header(headers, "idempotency-key"),
    normalize(_event, payload, boundHost) {
      if (boundHost) return normalizeGitLabHook(boundHost, payload)
      if (typeof host === "string") return normalizeGitLabHook(host, payload)
      return host().then(current => current ? normalizeGitLabHook(current, payload) : [])
    },
  }
}

function apiError(status: number, detail = ""): GitAccessError {
  switch (status) {
    case 401: return new GitAccessError("GitLab authorization expired or was revoked. Reconnect your GitLab account in Settings.", 403, "gitlab_auth_expired")
    case 403: return new GitAccessError("GitLab denied access. Check your project role (Developer or higher) and token scopes.", 403, "gitlab_access_denied")
    case 404: return new GitAccessError("GitLab could not find this project. Check your access to it.", 404, "repo_not_found")
    case 409:
    case 422:
      if (/already exists/i.test(detail)) return new GitAccessError("A merge request is already open for this branch on GitLab.", 422, "pr_already_exists")
      return new GitAccessError("GitLab could not open the merge request. Check the branch, its commits, and the title.", 422, "gitlab_validation_failed")
    default: return new GitAccessError("GitLab could not complete the request. Try again shortly.", 502, "gitlab_api_error")
  }
}

/** GitLab (gitlab.com or self-managed) as a git provider. */
export class GitLabProvider implements GitProvider {
  readonly id = "gitlab" as const
  readonly label = "GitLab"
  readonly changeNoun = "merge request"
  readonly credentials: CredentialFacet
  readonly repositories: RepositoryFacet
  readonly changes: ChangeFacet
  readonly webhooks: WebhookFacet
  readonly account: AccountFacet
  readonly admin: ProviderAdminFacet
  private readonly secret: string
  private readonly box: SecretBox
  private botAccountCache?: { key: string; promise: Promise<Account | null> }

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.secret = githubDeploymentSecret(config, store)
    this.box = new SecretBox(this.secret, "moyai-gitlab-v1")
    this.webhooks = gitlabWebhooks(() => this.host())
    this.credentials = {
      readToken: async (userId, repo) => {
        const settings = await this.requireSettings()
        if (!this.matchesHost(settings, repo)) {
          throw new GitAccessError("GitLab instance configuration changed. Retry the request.", 409)
        }
        return this.token(userId, "user-or-app", settings)
      },
      writeToken: async (userId, repo, branch, mode = "user-or-app") => {
        const settings = await this.requireSettings()
        if (!this.matchesHost(settings, repo)) return undefined
        const token = await this.token(userId, mode, settings)
        const project = await this.project(settings.url, repo, token)
        return project.archived || project.default_branch === branch || !writable(project) ? undefined : token
      },
      botLogin: async () => {
        const settings = await this.safeSettings()
        return settings ? (await this.botAccount(settings))?.username ?? null : null
      },
      commitIdentity: async userId => {
        const settings = await this.safeSettings()
        if (!settings) return undefined
        const link = userId ? await this.storedLink(userId, settings) : undefined
        const account = link ? { id: link.gitlabUserId, username: link.username } : await this.botAccount(settings)
        // GitLab links commits with this private address to the account, whatever its public email is.
        return account ? { name: account.username, email: `${account.id}-${account.username}@users.noreply.${new URL(settings.url).hostname}` } : undefined
      },
    }
    this.account = {
      status: userId => this.status(userId),
      authorizeUrl: (user, origin) => this.authorizeUrl(user, origin),
      completeOAuth: (code, state, user, origin) => this.completeOAuth(code, state, user, origin),
      disconnect: userId => this.disconnect(userId),
    }
    this.admin = {
      settings: () => this.adminSettings(),
      saveSettings: input => this.saveAdminSettings(input),
      clearSettings: () => this.clearAdminSettings(),
      saveWebhookSecret: secret => this.saveWebhookSecret(secret),
    }
    this.repositories = {
      catalog: userId => this.catalog(userId),
      isRegisteredLogin: login => this.isRegisteredLogin(login),
    }
    this.changes = {
      details: async (userId, ref) => {
        const settings = await this.requireSettings()
        if (!this.matchesHost(settings, ref.repo)) {
          throw new GitAccessError("GitLab instance configuration changed. Retry the request.", 409)
        }
        return this.details(settings.url, await this.token(userId, "user-or-app", settings), ref)
      },
      forBranch: (userId, repo, branch) => this.forBranch(userId, repo, branch),
      open: (userId, input, push, assertActive, mode) => this.open(userId, input, push, assertActive, mode),
      urlToRef: url => this.urlToRef(url),
      review: async (userId, ref) => {
        const { settings, client } = await this.mergeRequestClient(ref.repo)
        const user = await this.userToken(userId, settings)
        return gitlabMergeRequestDetails(client, { read: user ?? await this.token(userId, "user-or-app", settings), user }, repoKey(ref.repo), ref)
      },
      // Never the bot: a merge or close carries the user's own name.
      change: async (userId, ref, action) => {
        const { settings, client } = await this.mergeRequestClient(ref.repo)
        await changeGitLabMergeRequest(client, await this.token(userId, "linked-user", settings), ref, action)
      },
    }
  }

  /** The connected instance's client. Refuses a repository on another host, so a token never goes to the wrong one. */
  private async mergeRequestClient(repo: RepoRef): Promise<{ settings: StoredSettings; client: GitLabClient }> {
    const settings = await this.requireSettings()
    if (!this.matchesHost(settings, repo)) {
      throw new GitAccessError("GitLab instance configuration changed. Retry the request.", 409)
    }
    return { settings, client: { origin: settings.url, api: (path, token, init) => this.api(settings.url, path, token, init), apiError } }
  }

  private requireSecret(): void {
    if (!this.secret) {
      throw new GitAccessError("GitLab credentials require a secure deployment session secret.", 503)
    }
  }

  private decode<T>(key: string, raw: string | null): T | null {
    if (!raw) return null
    this.requireSecret()
    const value = this.box.open<T>(key, raw)
    if (!value) throw new GitAccessError("Could not decrypt GitLab settings. Check the deployment session secret.", 503)
    return value
  }

  private async storedSettings(): Promise<StoredSettings | null> {
    const raw = await this.store.getGatewayGrant(settingsKey)
    const settings = this.decode<StoredSettings>(settingsKey, raw)
    if (!settings?.url || (!settings.clientId && !settings.botToken)) return null
    return settings
  }

  private async safeSettings(): Promise<StoredSettings | null> {
    try { return await this.storedSettings() }
    catch (error) {
      if (error instanceof GitAccessError) return null
      throw error
    }
  }

  private async requireSettings(): Promise<StoredSettings> {
    const settings = await this.storedSettings()
    if (!settings) throw new GitAccessError("GitLab is not configured. Ask an admin to configure GitLab in Settings.", 400, "gitlab_not_configured")
    return settings
  }

  async host(): Promise<string | null> {
    const settings = await this.safeSettings()
    return settings ? new URL(settings.url).host.toLowerCase() : null
  }

  /** Projects sit under one group and up to 20 nested subgroups. */
  parseRepo(path: string, host?: string): RepoRef | undefined {
    return host && validRepoPath(path, 2, 21) ? { provider: "gitlab", host, path } : undefined
  }
  gitRemote(repo: RepoRef) { return { origin: `https://${repo.host}`, path: `/${repo.path}.git`, username: "oauth2" } }

  private matchesHost(settings: StoredSettings, repo: RepoRef): boolean {
    return new URL(settings.url).host.toLowerCase() === repo.host.toLowerCase()
  }

  async webhookBinding(): Promise<{ host: string; secret: string } | null> {
    const settings = await this.safeSettings()
    if (!settings?.webhookSecret) return null
    return { host: new URL(settings.url).host.toLowerCase(), secret: settings.webhookSecret }
  }

  async webhookSecret(): Promise<string | null> {
    return (await this.webhookBinding())?.secret ?? null
  }

  // ---- Admin settings --------------------------------------------------

  private toAdminView(settings: StoredSettings | null): GitProviderAdminView {
    return {
      configured: Boolean(settings),
      url: settings?.url ?? null,
      clientId: settings?.clientId ?? null,
      hasClientSecret: Boolean(settings?.clientSecret),
      hasBotToken: Boolean(settings?.botToken),
    }
  }

  async adminSettings(): Promise<GitProviderAdminView> {
    return this.toAdminView(await this.safeSettings())
  }

  async saveAdminSettings(input: GitProviderAdminInput): Promise<GitProviderAdminView> {
    this.requireSecret()
    const url = normalizeGitLabUrl(input.url)
    let saved: StoredSettings | null = null
    await this.store.updateGatewayGrant(settingsKey, async raw => {
      let current: StoredSettings | null = null
      try { current = this.decode<StoredSettings>(settingsKey, raw) }
      catch (error) { if (!(error instanceof GitAccessError)) throw error }
      // Do not carry OAuth secrets, bot tokens, or webhook secrets across different GitLab instances.
      const reusable = current && current.url === url ? current : null
      const clientId = input.clientId === undefined ? reusable?.clientId : (input.clientId?.trim() || undefined)
      let clientSecret: string | undefined
      if (clientId) {
        if (input.clientSecret === null) clientSecret = undefined
        else if (typeof input.clientSecret === "string" && input.clientSecret.trim()) clientSecret = input.clientSecret.trim()
        // Do not reuse a saved OAuth secret when the Application ID changed.
        else clientSecret = reusable && clientId === reusable.clientId ? reusable.clientSecret : undefined
        if (!clientSecret) {
          throw new GitAccessError("Enter both the GitLab OAuth Application ID and secret.", 400)
        }
      }
      let botToken: string | undefined
      if (input.botToken === null) botToken = undefined
      else if (typeof input.botToken === "string" && input.botToken.trim()) botToken = input.botToken.trim()
      else botToken = reusable?.botToken
      if (!clientId && !botToken) {
        throw new GitAccessError("Configure a GitLab OAuth application, a bot token, or both.", 400)
      }
      saved = { url, clientId, clientSecret, botToken, webhookSecret: reusable?.webhookSecret }
      return this.box.seal(settingsKey, saved)
    })
    this.botAccountCache = undefined
    return this.toAdminView(saved)
  }

  async clearAdminSettings(): Promise<void> {
    this.requireSecret()
    await this.store.updateGatewayGrant(settingsKey, async () => null)
    this.botAccountCache = undefined
  }

  async saveWebhookSecret(secret: string | null): Promise<void> {
    this.requireSecret()
    await this.store.updateGatewayGrant(settingsKey, async raw => {
      const current = this.decode<StoredSettings>(settingsKey, raw)
      if (!current?.url || (!current.clientId && !current.botToken)) {
        if (secret === null) return null
        throw new GitAccessError("GitLab is not configured. Ask an admin to configure GitLab in Settings.", 400, "gitlab_not_configured")
      }
      return this.box.seal(settingsKey, { ...current, webhookSecret: secret ?? undefined })
    })
  }

  // ---- OAuth user link -------------------------------------------------

  async authorizeUrl(user: AuthUser, origin: string): Promise<string> {
    const settings = await this.requireSettings()
    if (!settings.clientId || !settings.clientSecret) throw new GitAccessError("GitLab sign-in is not configured.", 400)
    const state = this.box.seal("gitlab-oauth-state", { userId: user.id, origin, expires: this.now() + STATE_TTL_MS } satisfies State)
    const url = new URL("/oauth/authorize", settings.url)
    url.search = new URLSearchParams({
      client_id: settings.clientId, redirect_uri: `${origin}${GITLAB_CALLBACK_PATH}`,
      response_type: "code", scope: "api", state,
    }).toString()
    return url.href
  }

  async completeOAuth(code: string, stateValue: string | undefined, user: AuthUser, origin: string): Promise<void> {
    const settings = await this.requireSettings()
    if (!settings.clientId || !settings.clientSecret) throw new GitAccessError("GitLab sign-in is not configured.", 400)
    const state = this.box.open<State>("gitlab-oauth-state", stateValue)
    if (!state || state.userId !== user.id || state.origin !== origin || state.expires <= this.now()) {
      throw new GitAccessError("GitLab sign-in expired. Start again from Settings.", 400)
    }
    const token = await this.oauthToken(settings, { grant_type: "authorization_code", code, redirect_uri: `${origin}${GITLAB_CALLBACK_PATH}` })
    const response = await this.api(settings.url, "/user", token.access_token)
    const me = UserResponse.safeParse(response.ok ? await response.json() : null)
    if (!me.success) throw new GitAccessError("GitLab did not return your account.", 502)
    const previous = await this.storedLink(user.id)
    await this.store.updateGatewayGrant(linkKey(user.id), async () => this.box.seal(linkKey(user.id), {
      token: token.access_token, refreshToken: token.refresh_token, username: me.data.username, gitlabUserId: me.data.id,
      expires: token.expires_in ? this.now() + token.expires_in * 1000 : undefined, origin: settings.url, clientId: settings.clientId,
    } satisfies Link))
    if (previous && previous.username.toLowerCase() !== me.data.username.toLowerCase()) {
      // Someone else may have claimed and linked the old username since.
      await this.store.updateGatewayGrant(loginKey(previous.username), async raw => raw === user.id ? null : raw)
    }
    await this.store.updateGatewayGrant(loginKey(me.data.username), async () => user.id)
  }

  async disconnect(userId: string): Promise<void> {
    const link = await this.storedLink(userId)
    await this.store.updateGatewayGrant(linkKey(userId), async () => null)
    if (link) await this.store.updateGatewayGrant(loginKey(link.username), async raw => raw === userId ? null : raw)
  }

  async status(userId: string): Promise<GitAccountStatus> {
    const settings = await this.safeSettings()
    if (!settings) return { configured: false }
    const link = await this.storedLink(userId, settings)
    return {
      configured: true as const, host: new URL(settings.url).host.toLowerCase(), url: settings.url,
      oauth: Boolean(settings.clientId && settings.clientSecret), bot: Boolean(settings.botToken),
      webhook: Boolean(settings.webhookSecret), connected: !!link, username: link?.username ?? null,
    }
  }

  /** The login index outlives a disconnect, a rename or a disabled account, so check the user behind it. */
  private async isRegisteredLogin(login: string): Promise<boolean> {
    const settings = await this.safeSettings()
    if (!settings) return false
    const userId = await this.store.getGatewayGrant(loginKey(login))
    if (!userId) return false
    const link = await this.storedLink(userId, settings).catch(() => undefined)
    if (link?.username.toLowerCase() !== login.toLowerCase()) return false
    return !usesDirectory(this.config) || isActiveDirectoryUser(this.store, userId)
  }

  private async storedLink(userId: string, expected?: StoredSettings) {
    if (!this.secret) return undefined
    const link = this.box.open<Link>(linkKey(userId), await this.store.getGatewayGrant(linkKey(userId)))
    if (!link) return undefined
    if (expected) {
      if (link.origin !== expected.url) return undefined
      if (!expected.clientId || !expected.clientSecret || link.clientId !== expected.clientId) return undefined
    }
    return link
  }

  private async oauthToken(settings: StoredSettings, params: Record<string, string>) {
    const response = await this.fetcher(new URL("/oauth/token", settings.url), {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: settings.clientId ?? "", client_secret: settings.clientSecret ?? "", ...params }),
      redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const parsed = TokenResponse.safeParse(response.ok ? await response.json().catch(() => null) : null)
    if (!parsed.success) throw new GitAccessError("GitLab authorization was not completed.", response.status === 400 || response.status === 401 ? 403 : 502, "gitlab_auth_expired")
    return parsed.data
  }

  /** The user's linked token, refreshed when close to expiry. */
  async userToken(userId: string, settings?: StoredSettings): Promise<string | undefined> {
    const resolved = settings ?? await this.safeSettings()
    if (!resolved) return
    const link = await this.storedLink(userId, resolved)
    if (!link) return
    if (!needsTokenRefresh(link.expires, this.now()) || !link.refreshToken) return link.token
    let token = link.token
    await this.store.updateGatewayGrant(linkKey(userId), async raw => {
      const current = this.box.open<Link>(linkKey(userId), raw)
      if (!current || current.origin !== resolved.url || !resolved.clientId || !resolved.clientSecret || current.clientId !== resolved.clientId) return raw
      if (current.refreshToken !== link.refreshToken) {
        token = current.token
        return raw
      }
      const next = await this.oauthToken(resolved, { grant_type: "refresh_token", refresh_token: current.refreshToken! })
      token = next.access_token
      return this.box.seal(linkKey(userId), {
        ...current, token: next.access_token, refreshToken: next.refresh_token ?? current.refreshToken,
        expires: next.expires_in ? this.now() + next.expires_in * 1000 : undefined, origin: resolved.url, clientId: resolved.clientId,
      } satisfies Link)
    })
    return token
  }

  /** linked-user requires the user's own GitLab identity; user-or-app falls back to the bot token. */
  async token(userId: string | undefined, mode: WriteMode, settings?: StoredSettings): Promise<string> {
    const resolved = settings ?? await this.requireSettings()
    const user = userId ? await this.userToken(userId, resolved) : undefined
    if (user) return user
    if (mode === "user-or-app" && resolved.botToken) return resolved.botToken
    throw new GitAccessError("Connect your GitLab account in Settings first.", 403, "gitlab_not_connected")
  }

  private botAccount(settings: StoredSettings): Promise<Account | null> {
    if (!settings.botToken) return Promise.resolve(null)
    const cacheKey = `${settings.url}\0${settings.botToken}`
    if (this.botAccountCache?.key === cacheKey) return this.botAccountCache.promise
    const promise = this.api(settings.url, "/user", settings.botToken)
      .then(async response => UserResponse.parse(response.ok ? await response.json() : null))
      .catch(() => {
        if (this.botAccountCache?.key === cacheKey) this.botAccountCache = undefined
        return null
      })
    this.botAccountCache = { key: cacheKey, promise }
    return promise
  }

  // ---- REST ------------------------------------------------------------

  api(origin: string, path: string, token: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${token}`)
    headers.set("accept", "application/json")
    if (init.body) headers.set("content-type", "application/json")
    return this.fetcher(`${origin}/api/v4${path}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init, headers, redirect: "error",
    })
  }

  private projectPath(repo: RepoRef) { return `/projects/${encodeURIComponent(repo.path)}` }

  private async project(origin: string, repo: RepoRef, token: string): Promise<Project> {
    const response = await this.api(origin, this.projectPath(repo), token)
    if (!response.ok) throw apiError(response.status)
    const parsed = ProjectResponse.safeParse(await response.json())
    if (!parsed.success || parsed.data.path_with_namespace.toLowerCase() !== repo.path.toLowerCase()) {
      throw new GitAccessError("GitLab returned invalid project details.", 502, "invalid_gitlab_response")
    }
    return parsed.data
  }

  private async catalog(userId?: string): Promise<{ organization: string | null; repositories: GitRepository[] }> {
    const settings = await this.safeSettings()
    if (!settings) return { organization: null, repositories: [] }
    const host = new URL(settings.url).host.toLowerCase()
    const token = await this.token(userId, "user-or-app", settings).catch(() => undefined)
    if (!token) return { organization: host, repositories: [] }
    const query = new URLSearchParams({
      membership: "true", min_access_level: String(DEVELOPER_ACCESS), archived: "false",
      order_by: "last_activity_at", per_page: "100",
    })
    const projects: Project[] = []
    // One deadline covers every page. Sessions can only reach listed projects, so keep what arrived before it.
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    for (let page: string | null = "1", count = 0; page && count < MAX_PROJECT_PAGES; count++) {
      query.set("page", page)
      try {
        const response: Response = await this.api(settings.url, `/projects?${query}`, token, { signal })
        if (!response.ok) throw apiError(response.status)
        const parsed = ProjectResponse.array().safeParse(await response.json())
        if (!parsed.success) throw new GitAccessError("GitLab returned invalid project details.", 502, "invalid_gitlab_response")
        projects.push(...parsed.data)
        page = response.headers.get("x-next-page")
      } catch (error) {
        if (!projects.length) throw error
        break
      }
    }
    return {
      organization: host,
      repositories: projects.map(project => ({
        id: `gitlab:${project.id}`, name: project.path,
        fullName: repoKey({ provider: "gitlab", host, path: project.path_with_namespace }),
        description: project.description ?? "", htmlUrl: project.web_url, cloneUrl: project.http_url_to_repo,
        defaultBranch: project.default_branch ?? "main", private: project.visibility !== "public", archived: project.archived,
      })),
    }
  }

  /** The open merge request for a branch of this project. Forks can use the same branch name, so their requests are skipped. */
  private async mergeRequestForBranch(origin: string, repo: RepoRef, token: string, branch: string, target?: string) {
    const query = new URLSearchParams({ state: "opened", source_branch: branch, per_page: "100" })
    if (target !== undefined) query.set("target_branch", target)
    const response = await this.api(origin, `${this.projectPath(repo)}/merge_requests?${query}`, token)
    if (!response.ok) throw apiError(response.status)
    const parsed = MergeRequestResponse.array().safeParse(await response.json())
    if (!parsed.success) throw new GitAccessError("GitLab returned invalid merge request details.", 502, "invalid_gitlab_response")
    return parsed.data.find(item => item.source_project_id === item.target_project_id)
  }

  private async details(origin: string, token: string, ref: ChangeRef): Promise<ChangeDetails> {
    const response = await this.api(origin, `${this.projectPath(ref.repo)}/merge_requests/${ref.number}`, token)
    if (!response.ok) throw apiError(response.status)
    const parsed = MergeRequestResponse.safeParse(await response.json())
    if (!parsed.success || parsed.data.iid !== ref.number || !parsed.data.sha) {
      throw new GitAccessError("GitLab returned invalid merge request details.", 502, "invalid_gitlab_response")
    }
    const status = parsed.data.detailed_merge_status ?? parsed.data.merge_status ?? "unknown"
    return {
      state: parsed.data.state === "opened" ? "open" : "closed",
      merged: parsed.data.state === "merged",
      mergeable: status === "mergeable" || status === "can_be_merged" ? true
        : ["checking", "unchecked", "preparing", "approvals_syncing", "unknown"].includes(status) ? null : false,
      mergeableState: status,
      headSha: parsed.data.sha,
    }
  }

  private async forBranch(userId: string, repo: RepoRef, branch: string) {
    const settings = await this.requireSettings()
    if (!this.matchesHost(settings, repo)) {
      throw new GitAccessError("GitLab instance configuration changed. Retry the request.", 409)
    }
    const token = await this.token(userId, "user-or-app", settings)
    const [project, mr] = await Promise.all([
      this.project(settings.url, repo, token).catch(() => undefined),
      this.mergeRequestForBranch(settings.url, repo, token, branch).catch(() => undefined),
    ])
    return {
      defaultBranch: project?.default_branch ?? undefined,
      openPullRequest: mr?.sha ? { url: mr.web_url, baseBranch: mr.target_branch, commit: mr.sha } : undefined,
    }
  }

  private async open(userId: string | undefined, input: OpenSessionPullRequest, push: (token: string) => Promise<void>,
    assertActive?: () => Promise<void>, mode: WriteMode = "user-or-app"): Promise<{ url: string }> {
    const settings = await this.requireSettings()
    const host = new URL(settings.url).host.toLowerCase()
    const repo = this.resolveKeyForHost(input.repository, host)
    const token = await this.token(userId, mode, settings)
    const project = await this.project(settings.url, repo, token)
    if (project.archived) throw new GitAccessError("GitLab projects that are archived cannot accept merge requests.", 403, "repo_archived")
    if (!writable(project)) throw new GitAccessError("Your GitLab identity needs Developer access to this project.", 403, "repo_write_denied")
    const base = input.baseBranch ?? project.default_branch ?? "main"
    if (input.branch === base || input.branch === project.default_branch) {
      throw new GitAccessError("Create a feature branch and commit your changes before opening a merge request.", 422, "default_branch_head")
    }
    const description = withMoyaiPrAttribution(input.body)
    // GitLab reads draft state from the title, so a new title keeps the prefix of a request that is still a draft.
    const updateDescription = async ({ iid, draft }: { iid: number; draft?: boolean }) => {
      await assertActive?.()
      const response = await this.api(settings.url, `${this.projectPath(repo)}/merge_requests/${iid}`, token, {
        method: "PUT", body: JSON.stringify({ title: draft ? `Draft: ${input.title}` : input.title, description }),
      })
      if (!response.ok) throw apiError(response.status)
    }
    if (input.updateExisting) {
      const existing = input.updateDescription
        ? await this.mergeRequestForBranch(settings.url, repo, token, input.branch, base) ?? await this.mergeRequestForBranch(settings.url, repo, token, input.branch)
        : await this.mergeRequestForBranch(settings.url, repo, token, input.branch)
      if (existing) {
        if (input.updateDescription && existing.target_branch !== base) {
          throw new GitAccessError(`The existing merge request targets ${existing.target_branch}, not ${base}. Retarget it manually before updating the description.`, 422, "existing_pr_base_mismatch")
        }
        await push(token)
        if (input.updateDescription) await updateDescription(existing)
        return { url: existing.web_url }
      }
    }
    if (input.baseBranch !== undefined) {
      const branch = await this.api(settings.url, `${this.projectPath(repo)}/repository/branches/${encodeURIComponent(base)}`, token)
      if (branch.status === 404) throw new GitAccessError("The base branch does not exist in this GitLab project.", 422, "base_branch_not_found")
      if (!branch.ok) throw apiError(branch.status)
    }
    await push(token)
    await assertActive?.()
    const created = await this.api(settings.url, `${this.projectPath(repo)}/merge_requests`, token, {
      method: "POST",
      body: JSON.stringify({
        source_branch: input.branch, target_branch: base, description,
        title: input.draft ? `Draft: ${input.title}` : input.title,
      }),
    })
    if (created.status === 409 || created.status === 422) {
      const detail = await created.text().catch(() => "")
      const existing = /already exists/i.test(detail) ? await this.mergeRequestForBranch(settings.url, repo, token, input.branch, base) : undefined
      if (!existing) throw apiError(created.status, detail)
      if (input.updateDescription) await updateDescription(existing)
      return { url: existing.web_url }
    }
    if (!created.ok) throw apiError(created.status)
    const parsed = MergeRequestResponse.safeParse(await created.json())
    if (!parsed.success) throw new GitAccessError("GitLab returned an invalid merge request response.", 502, "invalid_gitlab_response")
    return { url: parsed.data.web_url }
  }

  private resolveKeyForHost(key: string, host: string): RepoRef {
    const slash = key.indexOf("/")
    const repo = key.slice(0, slash).toLowerCase() === host ? this.parseRepo(key.slice(slash + 1), host) : undefined
    if (!repo) throw new GitAccessError("This repository is not on the configured GitLab host.", 404, "repo_not_found")
    return repo
  }

  async urlToRef(url: string): Promise<ChangeRef | undefined> {
    const settings = await this.safeSettings()
    if (!settings) return
    let parsed: URL
    try { parsed = new URL(url) } catch { return }
    if (parsed.origin !== settings.url) return
    const host = parsed.host.toLowerCase()
    const match = /^\/(.+)\/-\/merge_requests\/(\d+)$/.exec(parsed.pathname)
    const number = Number(match?.[2])
    const repo = match && this.parseRepo(match[1]!, host)
    return repo && Number.isSafeInteger(number) && number > 0 ? { repo, number } : undefined
  }
}

function writable(project: Project) {
  const level = Math.max(project.permissions?.project_access?.access_level ?? 0, project.permissions?.group_access?.access_level ?? 0)
  // Project access tokens and some service accounts get no permissions block; GitLab still enforces the push.
  return !project.permissions || level >= DEVELOPER_ACCESS
}
