import { createPrivateKey, randomBytes, sign } from "node:crypto"
import { z } from "zod"
import type { GitHubRepository, GitHubStatus, OpenSessionPullRequest } from "@moyai/shared"
import type { AppConfig } from "./config.js"
import { MemoryStore, type Store } from "./db/store.js"
import { GitHubAccessError, GitHubConnections, githubDeploymentSecret, needsTokenRefresh, type AppKey, type Install } from "./github-connections.js"
import { usesDirectory, type AuthUser } from "./auth/auth.js"
import { isActiveDirectoryUser } from "./auth/accounts.js"
import { withSpan } from "./telemetry.js"
import { SecretBox } from "./workspace/messages.js"
import { turnGrantExpiry, unexpiredGrant } from "./credentials/grants.js"
import { RepositoryPageCache } from "./repository-page-cache.js"
import { cachedGitHubPermission, githubPermissionDenialsActive, saveGitHubPermissionDenial, verifyGitHubPermission, type AppPermissionScope, type GitHubPermissionDenial } from "./github-permission-denials.js"

export { GitHubAccessError } from "./github-connections.js"

export class GitHubApiError extends GitHubAccessError {
  /** Identifier-like resource.field: code entries from GitHub's validation errors; safe to show the agent. */
  rejectedFields?: string
  /** GitHub's free-text validation errors. Matched against known refusals only; never shown to the agent. */
  upstreamErrors?: string[]
  /** What GitHub said about the rate limit that refused this request, if it was one. */
  rateLimit?: GitHubRateLimit
  constructor(message: string, statusCode: number, readonly failureStatus: number, upstreamStatus: number) {
    super(message, statusCode, undefined, { errorClass: "http", statusCode: upstreamStatus })
  }
}

// GitHub validation errors carry a structured errors array. Resource, field
// and code are identifier-like, unlike the free-text message, so only they are
// surfaced to the agent as the rejected fields.
export function githubRejectedFields(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return
  const errors = (body as { errors?: unknown }).errors
  if (!Array.isArray(errors)) return
  const identifier = /^[A-Za-z_][\w.-]{0,63}$/
  const entries: string[] = []
  for (const entry of errors.slice(0, 3)) {
    if (!entry || typeof entry !== "object") continue
    const { resource, field, code } = entry as { resource?: unknown; field?: unknown; code?: unknown }
    const parts = [resource, field].filter((part): part is string => typeof part === "string" && identifier.test(part))
    const safeCode = typeof code === "string" && identifier.test(code) ? code : undefined
    if (!parts.length && !safeCode) continue
    entries.push(`${parts.join(".") || "request"}: ${safeCode ?? "invalid"}`)
  }
  return entries.length ? entries.join("; ") : undefined
}

// Some refusals (approving your own pull request, a comment outside the diff) arrive
// only as plain strings in the errors array, beside a generic top-level message.
export function githubUpstreamErrors(body: unknown): string[] | undefined {
  if (!body || typeof body !== "object") return
  const errors = (body as { errors?: unknown }).errors
  if (!Array.isArray(errors)) return
  const texts = errors.slice(0, 10).flatMap(entry => typeof entry === "string" ? [entry]
    : entry && typeof entry === "object" && typeof (entry as { message?: unknown }).message === "string"
      ? [(entry as { message: string }).message] : [])
    .map(text => text.slice(0, 300))
  return texts.length ? texts : undefined
}

export class GitHubToolGuidanceError extends GitHubAccessError {}

const githubAppPermissionNames = new Map([
  ["actions", "Actions"],
  ["checks", "Checks"],
  ["statuses", "Commit statuses"],
  ["pull_requests", "Pull requests"],
  ["contents", "Contents"],
  ["issues", "Issues"],
  ["discussions", "Discussions"],
  ["deployments", "Deployments"],
  ["administration", "Administration"],
  ["metadata", "Metadata"],
])

export function githubAppPermissionLabel(key: string, level: string): string | undefined {
  const name = githubAppPermissionNames.get(key)
  if (name && (level === "read" || level === "write" || level === "admin")) return `${name}: ${level}`
}

class MissingGitHubAppPermission extends GitHubToolGuidanceError {
  constructor(message: string, readonly permission?: string, upstream?: GitHubAccessError["upstream"]) {
    super(message, 403, "app_permission_missing", upstream)
  }
}

export function githubAppPermissionError(required?: string, upstream?: GitHubAccessError["upstream"]): GitHubToolGuidanceError {
  const message = required
    ? `GitHub requires ${required} for this operation. Do not retry until that permission is granted. Ask a GitHub organization owner to grant or approve the required permission for the Moyai GitHub App.`
    : "GitHub did not identify the required permission. Do not retry until access changes. Ask a GitHub organization owner to check and grant or approve the required permission for the Moyai GitHub App."
  return new MissingGitHubAppPermission(message, required, upstream)
}

export class GitHubAppPermissionDenial extends GitHubToolGuidanceError {
  constructor(readonly denial: GitHubPermissionDenial, upstream?: GitHubAccessError["upstream"]) {
    super(githubAppPermissionError(denial.permission).message, 403, "app_permission_missing", upstream)
  }
}

export function formatAcceptedPermissions(value: string | null): string | undefined {
  const alternatives = (value ?? "").split(";").flatMap(group => {
    const labels = group.split(",").map(entry => {
      const match = /^([a-z_]+)\s*=\s*([a-z]+)$/.exec(entry.trim())
      return match && githubAppPermissionLabel(match[1]!, match[2]!)
    })
    return labels.every(Boolean) ? [labels.join(" and ")] : []
  })
  return alternatives.join(" or ") || undefined
}

export function isGitHubAppPermissionResponse(response: Response, detail: string) {
  return response.status === 403 && githubHttpFailureStatus(response, detail) === 403 &&
    !response.headers.has("x-github-sso") && /^resource not accessible by integration\.?$/i.test(detail.trim())
}

function permissionFromResponse(response: Response, detail: string, fallback?: string) {
  if (!isGitHubAppPermissionResponse(response, detail)) return
  return formatAcceptedPermissions(response.headers.get("x-accepted-github-permissions")) ?? fallback
}

class GitHubPullRequestBaseMismatchError extends GitHubToolGuidanceError {
  constructor(existingBase: string, requestedBase: string) {
    const display = (ref: string, fallback: string) => ref.length <= 255 && /^[^\s\p{C}]+$/u.test(ref) ? ref : fallback
    super(`The existing pull request targets ${display(existingBase, "a different base")}, not ${display(requestedBase, "the requested base")}. Retarget it manually before updating the description.`,
      422, "existing_pr_base_mismatch")
  }
}

export function githubHttpFailureStatus(response: Response, detail: string) {
  return response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" ||
    response.headers.has("retry-after") || /rate limit|abuse detection/i.test(detail)) ? 429 : response.status
}

export type GitHubRateLimit = { retryAfterSeconds?: number; contentCreation: boolean }

// GitHub blocks new comments, reviews, issues and pull requests for an account that creates
// too many in a short time, while reads keep working, and it extends the block when requests
// keep arriving. The wait and the kind of block are the two facts a caller needs to stop retrying.
export function githubRateLimit(response: Response, detail: string, limited?: boolean): GitHubRateLimit | undefined {
  if (!(limited ?? (response.status === 429 || githubHttpFailureStatus(response, detail) === 429))) return
  const header = response.headers.get("retry-after")?.trim() ?? ""
  const seconds = /^\d{1,5}$/.test(header) ? Number(header) : 0
  return { ...(seconds > 0 && { retryAfterSeconds: seconds }), contentCreation: /content creation/i.test(detail) }
}

/** Agent-safe guidance built only from fixed wording and GitHub's own wait in seconds. */
export function githubRateLimitHint(limit: GitHubRateLimit | undefined, plain: string) {
  if (!limit || (!limit.contentCreation && limit.retryAfterSeconds === undefined)) return plain
  const wait = limit.retryAfterSeconds === undefined ? "Wait at least a minute before retrying"
    : `Wait ${limit.retryAfterSeconds} second${limit.retryAfterSeconds === 1 ? "" : "s"} before retrying`
  return limit.contentCreation
    ? `GitHub is temporarily blocking new comments, reviews, issues and pull requests from this account. Reads still work. ${wait}: each attempt during the block extends it. Then combine what is left into fewer writes.`
    : `GitHub rate limit reached. ${wait}.`
}

function githubTransportError(error: unknown) {
  const timeout = error instanceof DOMException && error.name === "TimeoutError"
  return new GitHubAccessError("GitHub could not be reached. Try again shortly.", 502, timeout ? "github_timeout" : "github_transport_error",
    { errorClass: timeout ? "timeout" : "transport" })
}

class GitHubPageHttpError extends GitHubAccessError {
  constructor(message: string, readonly httpStatus: number, readonly rateLimited = false) {
    super(message, 502, rateLimited ? "rate_limited" : undefined, { errorClass: "http", statusCode: httpStatus })
  }
}

const UserRepoSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  owner: z.object({ login: z.string() }),
  description: z.string().nullable(),
  default_branch: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
})

const InstallationSchema = z.object({
  id: z.number().int().positive(),
  app_id: z.number().int().positive(),
  account: z.object({ login: z.string(), type: z.literal("Organization") }),
  repository_selection: z.enum(["all", "selected"]),
  suspended_at: z.string().nullable().optional(),
  permissions: z.record(z.string()).default({}),
})
type Installation = z.infer<typeof InstallationSchema>
const AppInstallationsSchema = z.array(InstallationSchema.extend({
  account: z.object({ login: z.string().optional(), type: z.string().optional() }).nullable(),
}))

function installationRefs(installations: Installation[]): Install[] {
  return installations.map(item => ({ id: item.id, organization: item.account.login }))
}

const RepositoryPageSchema = z.object({
  repositories: z.array(UserRepoSchema),
})
const maxRepositoryPages = 10_000
const repositoryPageConcurrency = 8
const installationTokenCacheLimit = 128
const APP_PERMISSION_TTL_MS = 5 * 60_000
/** A page this fresh is served without a conditional GET; after that the stored ETag revalidates it. */
const REPOSITORY_PAGE_FRESH_MS = 60_000
const runnerGitHubAuthorizationMaxAgeMs = 5_000

function lastRepositoryPage(link: string | null, path: string): number | undefined {
  for (const part of link?.split(",") ?? []) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="last"\s*$/.exec(part)
    if (!match) continue
    try {
      const url = new URL(match[1]!)
      const page = Number(url.searchParams.get("page"))
      if (url.origin === "https://api.github.com" && url.pathname === path &&
        url.searchParams.get("per_page") === "100" && Number.isInteger(page) && page > 1 && page <= maxRepositoryPages) return page
    } catch { return undefined }
  }
}
const scopedCredentialsKey = "MOYAI_GITHUB_REPO_TOKENS"
const gitIdentityKey = "MOYAI_GIT_COMMITTER"

type GitIdentity = { name: string; email: string }
const GitHubAccountSchema = z.object({ id: z.number().int().positive(), login: z.string().min(1) })
const BotAccountSchema = GitHubAccountSchema.extend({ type: z.string() })

function noreplyIdentity(account: z.infer<typeof GitHubAccountSchema>): GitIdentity {
  return { name: account.login, email: `${account.id}+${account.login}@users.noreply.github.com` }
}
type InstallationToken = { token: string; expires: number }
type InstallationScope = { permissions: Record<string, string> }
type RefreshScope = { appId: string; installationId: number; repositoryId: number; authorization: string; permissions: Record<string, string> }
type TurnBinding = { runId: string; sessionId: string; userId: string; writerEpoch: number; sandboxId: string }
type RefreshGrant = { expiresAt: number; scopes: Record<string, RefreshScope> }
const refreshPurpose = "github-installation-turn"

function refreshGrant(app: AppKey, grants: { installation: Installation; issued: InstallationToken; repositories: GitHubRepository[] }[]): RefreshGrant {
  const scopes = Object.fromEntries(grants.flatMap(({ installation, repositories }) => repositories.map(repo => [
    repo.fullName.toLowerCase(), {
      appId: app.id, installationId: installation.id, repositoryId: Number(repo.id),
      authorization: installationAuthorization(installation), permissions: installationScope(installation).permissions,
    },
  ])))
  return { expiresAt: Math.min(...grants.map(grant => grant.issued.expires)), scopes }
}

// Workspace Git credentials and per-operation API credentials have separate scopes.
function installationScope(installation: Installation): InstallationScope {
  const permissions: Record<string, string> = {}
  for (const key of ["contents", "pull_requests"]) {
    const level = permission(installation.permissions[key])
    if (level !== "none") permissions[key] = level
  }
  return { permissions }
}

type GraphqlWrite = "pull_requests" | "auto-merge" | "discussions"
type RepositoryAccess = GraphqlWrite | "git-read" | "pr-read" | "api-read" | "open-pr" | "comment" |
  "contents" | "issues" | "actions"
type RepositoryCredential = { token: string; scope?: AppPermissionScope; installationId?: number; permissions?: Record<string, string> }

function repositoryPermissions(installation: Installation, access: RepositoryAccess): Record<string, string> {
  const granted = installation.permissions
  const requested: Record<string, string> = {}
  if (access === "api-read") {
    for (const key of ["contents", "pull_requests", "issues", "discussions", "checks", "actions", "statuses", "deployments", "administration", "metadata"]) {
      if (permission(granted[key]) !== "none") requested[key] = "read"
    }
    if (!Object.keys(requested).length) throw githubAppPermissionError()
  } else if (access === "git-read" || access === "pr-read") {
    const key = access === "git-read" ? "contents" : "pull_requests"
    if (permission(granted[key]) === "none") throw githubAppPermissionError(githubAppPermissionLabel(key, "read"))
    requested[key] = "read"
  } else {
    const scope = access === "comment" ? (granted.issues === "write" ? "issues" : "pull_requests") : access
    const keys = scope === "open-pr" ? ["contents"] : scope === "auto-merge" ? ["contents", "pull_requests"] : [scope]
    for (const key of keys) {
      if (granted[key] !== "write") {
        const label = githubAppPermissionLabel(key, "write")
        throw githubAppPermissionError(access === "comment" ? `${githubAppPermissionLabel("issues", "write")} or ${label}` : label)
      }
      requested[key] = "write"
    }
    if (access === "open-pr" && permission(granted.pull_requests) !== "none") {
      requested.pull_requests = granted.pull_requests!
    }
  }
  return requested
}

// Only the write operations supported by the GitHub tools are exposed to the CLI.
function apiOperation(method: string, resource: string): RepositoryAccess {
  if (method === "GET") return "api-read"
  const route = `${method} ${resource}`
  if (/^POST actions\/(runs\/\d+\/rerun(-failed-jobs)?|workflows\/[^/]+\/dispatches)$/.test(route)) return "actions"
  // GitHub documents only Contents write for the REST merge endpoint.
  // https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request
  if (/^(POST releases|PUT pulls\/\d+\/merge)$/.test(route)) return "contents"
  if (/^(PATCH pulls\/\d+|POST pulls\/\d+\/(reviews|requested_reviewers|comments(\/\d+\/replies)?)|(PATCH|DELETE) pulls\/comments\/\d+)$/.test(route)) return "pull_requests"
  if (/^(POST issues|PATCH issues\/\d+)$/.test(route)) return "issues"
  if (/^(POST labels|POST issues\/\d+\/(labels|comments)|(POST|DELETE) issues\/\d+\/assignees|DELETE issues\/\d+\/labels\/[^/]+|(PATCH|DELETE) issues\/comments\/\d+)$/.test(route)) return "comment"
  throw new GitHubAccessError("This GitHub operation is not supported by the API relay.", 403)
}

function apiReadPermission(resource: string) {
  if (!resource) return "Metadata: read"
  if (/^pulls(?:\/|$)/.test(resource)) return "Pull requests: read"
  if (/^(?:contents|releases)(?:\/|$)/.test(resource)) return "Contents: read"
  if (/^branches\/[^/]+\/protection$/.test(resource)) return "Administration: read"
  if (/^issues\/\d+\/comments$/.test(resource) || resource === "labels") return
  if (/^issues(?:\/|$)/.test(resource)) return "Issues: read"
}

function permissionKey(permissions: Record<string, string>): string {
  return JSON.stringify(Object.entries(permissions).sort())
}

function installationAuthorization(installation: Installation): string {
  return JSON.stringify([installation.id, installation.account.login.toLowerCase(),
    installation.repository_selection, permissionKey(installation.permissions)])
}

function repositoryAuthorization(repositories: GitHubRepository[]): string {
  return JSON.stringify(repositories.map(repo => [repo.id, repo.fullName.toLowerCase()]).sort())
}

function githubEnv(token: string, scoped?: Map<string, string>): Record<string, string> {
  return {
    GH_TOKEN: token, GITHUB_TOKEN: token,
    ...(scoped?.size ? { [scopedCredentialsKey]: JSON.stringify(Object.fromEntries(scoped)) } : {}),
  }
}

const UserInstallationsSchema = z.object({
  installations: z.array(z.object({
    id: z.number().int().positive(),
    account: z.object({ login: z.string(), type: z.string() }),
    suspended_at: z.string().nullable().optional(),
  })),
})

export type GitHubWriteMode = "linked-user" | "user-or-app"

export interface RepositoryWorkspaceContext {
  promptPrefix: string
  repositories?: string[]
  /** Commit identity per non-GitHub host. GitHub's is in env. */
  gitIdentities?: Record<string, GitIdentity>
  workspaceFiles: Record<string, string>
  env: Record<string, string>
  scopedSecrets?: string[]
  revalidate?: () => Promise<void>
  credentialsForRunner?: () => Promise<{ env: Record<string, string>; scopedSecrets?: string[]; refreshGrant?: RefreshGrant }>
}

export const MOYAI_PR_ATTRIBUTION = "🤖 Generated with [Moyai](https://github.com/BerriAI/moyai)"
export const localHandoffInstructions = "When the session owner explicitly requests local-only code changes, do not push or open a PR. Commit the intended changes locally and call export_local_handoff on the moyai MCP server with the repository, checkout path, branch, exact base commit and full HEAD SHA. In your final response report the base, branch and full HEAD SHA and link the saved patch returned by the tool. Only export when the session owner explicitly requests local-only work; never use a public artifact host for this patch. If the export fails or is empty, say that no patch was delivered."

/**
 * Published pull requests credit Moyai, whichever coding harness wrote the
 * description: harness attribution footers are replaced and the Moyai footer
 * is appended when missing. Harness footers are matched only as standalone
 * lines, so prose mentioning a harness is left alone.
 */
export function withMoyaiPrAttribution(body: string): string {
  const harnessFooter = /^\s*(?:🤖\s*)?generated with (?:\[[^\]]+\]\([^)]*\)|claude(?: code)?|(?:openai )?codex|cursor|hermes|opencode|(?:github )?copilot|commit)[.!]?\s*$/i
  const moyaiFooter = /^\s*(?:🤖\s*)?generated with (?:\[moyai\]\(https:\/\/github\.com\/BerriAI\/moyai\)|moyai)[.!]?\s*$/i
  const kept = body.split("\n").filter(line => !harnessFooter.test(line) || moyaiFooter.test(line)).join("\n").trimEnd()
  if (kept.split("\n").some(line => moyaiFooter.test(line))) return kept
  return (kept ? kept + "\n\n" : "") + MOYAI_PR_ATTRIBUTION
}

/**
 * Whether fetch would send this API path as written. Validates segments before fetch can
 * normalize them and keeps query values opaque. Encoded separators and dot segments are
 * inspected without changing valid literal percent signs in label names and branch refs.
 */
export function safeGitHubApiPath(path: string) {
  const pathname = path.split("?")[0]!
  const decodedPath = pathname.replace(/%(?:25)*2f/gi, "/").replace(/%(?:25)*2e/gi, ".")
  return pathname.startsWith("/") && !/[\s#\\]/.test(path) && !decodedPath.includes("//") && !/%(?:25)*5c/i.test(pathname) &&
    !decodedPath.split("/").some(segment => segment === "." || segment === "..")
}

export class GitHubAccess {
  readonly connections: GitHubConnections
  private readonly multiPageCatalogs = new Set<string>()
  private readonly installationTokens = new Map<string, { token: string; expires: number }>()
  private readonly repositoryPages: RepositoryPageCache<{
    repositories: z.infer<typeof RepositoryPageSchema>["repositories"]
    link: string | null
  }>
  private legacyInstallationId?: number
  private readonly turnCredentials?: SecretBox

  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly store: Store = new MemoryStore(),
  ) {
    this.connections = new GitHubConnections(config, store, fetcher, now)
    this.repositoryPages = new RepositoryPageCache(REPOSITORY_PAGE_FRESH_MS, 256, now)
    const secret = githubDeploymentSecret(config, store)
    if (secret) this.turnCredentials = new SecretBox(secret, "moyai-github-turn-v1")
  }

  get appConfigured(): boolean {
    return Boolean(this.connections.legacyApp)
  }

  get organization(): string | null {
    return this.config.githubOrganization?.trim() || null
  }

  async configureApp(user: AuthUser, credentials: { clientId: string; clientSecret: string; privateKey: string }): Promise<void> {
    await this.connections.saveApp(user, async () => {
      const { clientId, clientSecret, privateKey } = credentials
      const response = await this.request("/app", this.appJwt({ id: clientId, pem: privateKey }, "setup"))
      const app = z.object({
        id: z.number().int().positive(),
        slug: z.string().regex(/^[a-zA-Z0-9-]+$/),
        client_id: z.string().min(1),
      }).safeParse(await this.readJson(response))
      if (response.status === 401 || response.status === 403) {
        throw new GitHubAccessError("GitHub could not authenticate the app. Check the Client ID and private key.", 400)
      }
      if (!response.ok || !app.success) throw new GitHubAccessError("GitHub could not verify the app. Try again shortly.")
      if (app.data.client_id !== clientId) {
        throw new GitHubAccessError("Enter the Client ID from your GitHub App settings, not the App ID.", 400)
      }
      await this.verifyClientSecret(app.data.client_id, clientSecret)
      const appKey = { id: String(app.data.id), slug: app.data.slug, pem: privateKey }
      const installations = installationRefs(await this.appInstallations(appKey))
      return { app: { ...app.data, client_secret: clientSecret, pem: privateKey }, installations }
    })
  }

  async status(userId?: string, admin = false): Promise<GitHubStatus> {
    const settings = await this.connections.settings()
    const client = this.connections.client(settings)
    const link = await this.connections.link(userId, client)
    const canManage = this.connections.canManage(userId, admin, settings)
    const account = { canManage, accountLinkAvailable: Boolean(client), linkedAccount: link?.login ?? null }

    if (!this.appConfigured) {
      const app = this.connections.app(settings)
      const managedApp = Boolean(settings)
      const installations = settings && app ? await this.appInstallations(app) : []
      if (settings) await this.connections.syncInstallations(settings, installationRefs(installations))
      const active = installations.filter(item => !item.suspended_at)
      const organizations = [...new Set(active.map(item => item.account.login))]
      const installation = active.find(hasContentsAccess) ?? active[0] ?? installations[0]
      return {
        ...account, managedApp, organizations, configured: Boolean(app || client),
        organization: organizations[0] ?? null,
        installed: managedApp ? installations.length > 0 : Boolean(link),
        suspended: installations.length > 0 && active.length === 0,
        installUrl: canManage && managedApp ? "/api/github/install/start" : null,
        manageUrl: installation ? this.manageUrl(installation.account.login, installation.id) : null,
        repositorySelection: null,
        permissions: installation ? installationPermissions(installation) : null,
      }
    }

    const base: GitHubStatus = {
      ...account,
      configured: this.appConfigured,
      organization: this.organization,
      installed: false,
      suspended: false,
      installUrl: this.appConfigured ? `https://github.com/apps/${encodeURIComponent(this.config.githubAppSlug!.trim())}/installations/new` : null,
      manageUrl: null,
      repositorySelection: null,
      permissions: null,
    }
    if (!this.appConfigured) return base
    const installation = await this.findInstallation()
    if (!installation) return base
    return {
      ...base,
      installed: true,
      suspended: Boolean(installation.suspended_at),
      manageUrl: this.manageUrl(installation.account.login, installation.id),
      repositorySelection: installation.repository_selection,
      permissions: installationPermissions(installation),
    }
  }

  private manageUrl(organization: string, id: number): string {
    return `https://github.com/organizations/${encodeURIComponent(organization)}/settings/installations/${id}`
  }

  async completeOAuth(code: string, state: string | undefined, user: AuthUser, origin: string): Promise<boolean> {
    const callback = this.connections.state(state, user, origin, ["link", "verify-install"])
    return this.connections.completeOAuth(code, callback, user,
      async token => {
        const app = this.connections.app(await this.connections.settings())
        if (!app) return []
        const installations = (await this.userInstallations(token)).filter(item => item.id === callback.installationId)
        return (await Promise.all(installations.map(async item => {
          const match = await this.findInstallationById(app, item.id)
          return match && !match.suspended_at ? { id: match.id, organization: match.account.login } : null
        }))).filter(item => item !== null)
      })
  }

  private async userInstallations(token: string): Promise<Install[]> {
    return withSpan("moyai.github.user_installations", {}, async () => {
      const installs: Install[] = []
      for (let page = 1; ; page++) {
        const response = await withSpan("moyai.github.user_installations.page", { "moyai.github.page": page }, () =>
          this.request(`/user/installations?per_page=100&page=${page}`, token))
        const parsed = response.ok ? UserInstallationsSchema.safeParse(await this.readJson(response)) : null
        if (!parsed?.success) throw new GitHubAccessError("GitHub App installations could not be loaded. Try again shortly.")
        for (const item of parsed.data.installations) {
          if (item.account.type === "Organization" && !item.suspended_at) {
            installs.push({ id: item.id, organization: item.account.login })
          }
        }
        if (parsed.data.installations.length < 100) return installs
        if (page >= 10_000) throw new GitHubAccessError("The GitHub App installations could not be loaded completely.")
      }
    })
  }

  async repositoryCatalog(userId?: string) {
    const { repositories, scopeLabel } = await this.repositoryAccess(userId)
    return { organization: scopeLabel, repositories }
  }

  async issueRepositoryAccess(repository: string, repositoryId: number, installationId: number) {
    const [owner, name] = repository.split("/")
    if (!owner || !name || name === "." || name === ".." || !this.matchesOrganization(owner)) return null
    const settings = await this.connections.settings()
    const app = this.connections.app(settings)
    if (!app || (!this.connections.legacyApp && !settings?.installations.some(item => item.id === installationId))) return null
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
    const response = await this.request(`${repoPath}/installation`, this.appJwt(app))
    if (response.status === 404) return null
    if (!response.ok) throw new GitHubAccessError("GitHub repository access could not be checked. Try again shortly.")
    const { data } = InstallationSchema.safeParse(await this.readJson(response))
    if (!data || data.id !== installationId || String(data.app_id) !== app.id ||
      data.account.login.toLowerCase() !== owner.toLowerCase() || data.suspended_at ||
      permission(data.permissions.issues) === "none") return null

    const client = this.connections.client(settings)
    const matches = (repo: GitHubRepository) =>
      repo.id === String(repositoryId) && repo.fullName.toLowerCase() === repository && !repo.archived
    let sharedAccess: Promise<boolean> | undefined
    const checkSharedAccess = async () => {
      const token = await this.createInstallationToken(app, installationId, {
        repository_ids: [repositoryId], permissions: { issues: "read" },
      })
      const result = await this.request(repoPath, token)
      if (result.status === 404) return false
      if (!result.ok) throw new GitHubAccessError("GitHub repository access could not be checked. Try again shortly.")
      const repo = UserRepoSchema.parse(await this.readJson(result))
      return repo.id === repositoryId && `${repo.owner.login}/${repo.name}`.toLowerCase() === repository && !repo.archived
    }
    return async (userId: string) => {
      const link = await this.connections.token(userId, client)
      if (!link) return sharedAccess ??= checkSharedAccess()
      if (!settings || this.connections.legacyClient) {
        return (await this.repositoriesForUserToken(link.token)).some(matches)
      }
      try {
        return (await this.repositoriesForToken(link.token, `/user/installations/${installationId}/repositories`, owner)).some(matches)
      } catch (error) {
        if (error instanceof GitHubPageHttpError && !error.rateLimited && [401, 403, 404].includes(error.httpStatus)) return false
        throw error
      }
    }
  }

  async isRegisteredGitHubLogin(login: string): Promise<boolean> {
    return this.connections.isRegisteredGitHubLogin(login)
  }

  private appPermissionScope(repository: string, app: AppKey, settings: Awaited<ReturnType<GitHubConnections["settings"]>>): AppPermissionScope {
    const owner = repository.split("/")[0]!.toLowerCase()
    return {
      repository, appId: app.id,
      installationIds: this.connections.legacyApp ? undefined :
        settings?.installations.filter(item => item.organization.toLowerCase() === owner).map(item => item.id),
    }
  }

  // Installation records already pass through here at every turn start and on every App-token call.
  // Keeping the newest one per organization tells whether the App holds a permission before a tool is offered.
  private readonly appPermissions = new Map<string, {
    expires: number; asked: number; granted?: Record<string, string>; pending?: Promise<Record<string, string> | undefined>
  }>()

  private appClientId?: Promise<boolean | undefined>
  private linkedClientIsApp?: boolean

  // asked is when the request for this record left. Answers can arrive out of order, and the newest question wins.
  private rememberInstallation(app: AppKey, installation: Installation, asked: number) {
    const key = `${app.id}:${installation.account.login.toLowerCase()}`
    if ((this.appPermissions.get(key)?.asked ?? 0) > asked) return
    this.appPermissions.set(key, {
      expires: Date.now() + APP_PERMISSION_TTL_MS, asked, granted: installation.suspended_at ? undefined : installation.permissions,
    })
  }

  /**
   * The level the GitHub App holds for one permission in the repository's organization, when that level
   * bounds the credential making the call: the App's own token, or a linked account's token issued by the
   * same App. Undefined when it cannot be told. With cached set, answers from the last record this server
   * saw without waiting on GitHub, and refreshes an old or missing record in the background.
   */
  async appPermission(repository: string, key: string, options: { userId?: string; cached?: boolean } = {}):
  Promise<"none" | "read" | "write" | undefined> {
    const owner = repository.split("/")[0]!.toLowerCase()
    const settings = await this.connections.settings()
    const app = this.connections.app(settings)
    if (!app || !this.matchesOrganization(owner)) return
    // A separately configured OAuth client may be another GitHub App with its own permissions. The App
    // reports its own client ID, read once per server, which tells whether the linked token is the App's.
    const client = this.connections.legacyClient
    if (client && options.userId && await this.connections.link(options.userId, client)) {
      this.appClientId ??= this.request("/app", this.appJwt(app))
        .then(async response => z.object({ client_id: z.string() }).safeParse(response.ok ? await this.readJson(response) : null).data?.client_id)
        .then(id => (this.linkedClientIsApp = id === undefined ? undefined : id === client.id), () => undefined)
        .finally(() => { if (this.linkedClientIsApp === undefined) this.appClientId = undefined })
      if (!(options.cached ? this.linkedClientIsApp : await this.appClientId)) return
    }
    const cacheKey = `${app.id}:${owner}`
    const entry = this.appPermissions.get(cacheKey)
    let granted = entry?.granted
    if (!entry || entry.expires <= Date.now()) {
      const lookup = async () => {
        if (this.connections.legacyApp) return this.organization ? await this.findInstallation() : null
        const stored = settings?.installations.find(item => item.organization.toLowerCase() === owner)
        return stored ? this.findInstallationById(app, stored.id) : null
      }
      const asked = Date.now()
      const pending: Promise<Record<string, string> | undefined> = entry?.pending ?? lookup()
        .then(found => found && !found.suspended_at ? found.permissions : undefined, () => undefined)
        .then(found => {
          // A record saved while this lookup was in flight is newer than its answer, so it stays.
          const current = this.appPermissions.get(cacheKey)
          if (current?.pending !== pending) return current?.granted
          this.appPermissions.set(cacheKey, { expires: Date.now() + APP_PERMISSION_TTL_MS, asked, granted: found })
          return found
        })
      this.appPermissions.set(cacheKey, { expires: entry?.expires ?? 0, asked: entry?.asked ?? 0, granted, pending })
      if (!options.cached) granted = await pending
    }
    return granted && permission(granted[key])
  }

  async assertGitHubPermissions(userId: string | undefined, repository: string, permissions: readonly string[]) {
    if (!githubPermissionDenialsActive()) return
    const settings = await this.connections.settings()
    const app = this.connections.app(settings)
    if (!app || !this.matchesOrganization(repository.split("/")[0]!) ||
        await this.connections.link(userId, this.connections.client(settings))) return
    const denial = await cachedGitHubPermission(this.appPermissionScope(repository, app, settings), permissions)
    if (denial) throw new GitHubAppPermissionDenial(denial)
  }

  private async repositoryCredential(userId: string | undefined, repository: string, access: RepositoryAccess, mode: GitHubWriteMode = "user-or-app") {
    const settings = await this.connections.settings()
    const link = userId ? await this.connections.token(userId, this.connections.client(settings)) : null
    if (mode === "linked-user" && !link?.token) throw new GitHubAccessError("Connect your GitHub account to write to GitHub.", 403, "github_not_connected")
    const app = this.connections.app(settings)
    if (!link && !app) throw new GitHubAccessError("Connect your GitHub account or ask an administrator to configure the GitHub App.", 403, "github_not_connected")
    const [owner, name] = repository.split("/")
    const repoPath = `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}`
    if (!this.matchesOrganization(owner!)) {
      throw new GitHubAccessError("This repository is outside the configured GitHub organization.", 403, "repo_outside_org")
    }
    const installationToken = async () => {
      const scope = this.appPermissionScope(repository, app!, settings)
      const pushPermission = access === "open-pr" ? "Contents: write" : undefined
      if (pushPermission) {
        const denial = await cachedGitHubPermission(scope, [pushPermission])
        if (denial) throw new GitHubAppPermissionDenial(denial)
      }
      const asked = Date.now()
      const installed = await this.request(`${repoPath}/installation`, this.appJwt(app!))
      if (!installed.ok) throw await pullRequestError(installed)
      const installation = InstallationSchema.safeParse(await this.readJson(installed))
      if (!installation.success) {
        throw new GitHubAccessError("GitHub could not find this repository. Check your access and that the GitHub App is installed on it.",
          404, "invalid_github_response", { errorClass: "invalid_response", statusCode: installed.status })
      }
      if (String(installation.data.app_id) === app!.id) this.rememberInstallation(app!, installation.data, asked)
      if (installation.data.suspended_at ||
          String(installation.data.app_id) !== app!.id ||
          installation.data.account.login.toLowerCase() !== owner!.toLowerCase() ||
          (!this.connections.legacyApp && !settings?.installations.some(item => item.id === installation.data.id))) {
        throw new GitHubAccessError("GitHub could not find this repository. Check your access and that the GitHub App is installed on it.",
          404, "installation_not_authorized")
      }
      const installationId = installation.data.id
      let permissions: Record<string, string>
      try {
        permissions = repositoryPermissions(installation.data, access)
      } catch (error) {
        if (githubPermissionDenialsActive() && error instanceof MissingGitHubAppPermission && error.permission) {
          const denial = { scope, installationId, permission: error.permission }
          if (error.permission === pushPermission) await saveGitHubPermissionDenial(denial, pushPermission)
          throw new GitHubAppPermissionDenial(denial)
        }
        throw error
      }
      const token = await this.createInstallationToken(app!, installationId, { repositories: [name!], permissions })
      return { token, installationId, scope, permissions }
    }
    const credential: RepositoryCredential =
      link ? { token: link.token } : await installationToken()
    const prUrl = (number: number) => ({ url: `https://github.com/${owner}/${name}/pull/${number}` })
    const managedApp = settings && !this.connections.legacyClient && !this.connections.legacyApp ? app : null
    return { link, repoPath, ...credential, prUrl, owner: owner!, managedApp }
  }

  /** The user's own permissions on a repository through their linked account, or null without one. */
  async linkedUserPermissions(userId: string, repository: string): Promise<Record<string, boolean> | null> {
    const [owner, name] = repository.split("/")
    if (!owner || !name || !this.matchesOrganization(owner)) return null
    const settings = await this.connections.settings()
    const link = await this.connections.token(userId, this.connections.client(settings))
    if (!link?.token) return null
    const response = await this.request(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, link.token)
    // GitHub hides repositories a user cannot see with 404, a definite answer.
    // A 403 can be a rate limit, so it and other failures are not cached.
    if (response.status === 404) return null
    if (!response.ok) throw new GitHubAccessError(`GitHub permission check failed (${response.status}).`, 502)
    const parsed = z.object({ permissions: z.record(z.boolean()).optional() }).safeParse(await this.readJson(response))
    return parsed.success ? parsed.data.permissions ?? null : null
  }

  async apiRequest(
    userId: string | undefined,
    path: string,
    options: { repository: string; method?: string; graphqlMutation?: GraphqlWrite; body?: string | Uint8Array | null; headers?: Record<string, string>; signal?: AbortSignal; redirect?: RequestInit["redirect"]; mode?: GitHubWriteMode; permission?: string; preservePermission403?: boolean },
  ): Promise<Response> {
    const { repository, method = "GET" } = options
    const pathname = path.split("?")[0]!
    if (!safeGitHubApiPath(path)) throw new GitHubAccessError("Invalid GitHub API path.", 403)
    const prefix = `/repos/${repository}`
    const graphql = path === "/graphql" && method === "POST"
    if (!graphql && pathname !== prefix && !pathname.startsWith(prefix + "/")) {
      throw new GitHubAccessError("A matching GitHub repository is required.", 403)
    }
    const resource = pathname.slice(prefix.length + 1)
    const access = graphql ? options.graphqlMutation ?? "api-read" : apiOperation(method, resource)
    const required = options.permission ?? (access === "api-read" ? (graphql ? undefined : apiReadPermission(resource)) :
      access === "comment" ? undefined :
      access === "auto-merge" ? "Contents: write and Pull requests: write" : githubAppPermissionLabel(access, "write"))
    const latchKey = required && access === "comment" ? `${required} (either Issues or Pull requests grant)` : required
    let credential: RepositoryCredential
    try {
      if (latchKey && options.mode !== "linked-user") await this.assertGitHubPermissions(userId, repository, [latchKey])
      credential = await this.repositoryCredential(userId, repository, access, options.mode)
    } catch (error) {
      if (!(error instanceof GitHubAppPermissionDenial)) throw error
      if (latchKey) await saveGitHubPermissionDenial(error.denial, latchKey)
      if (options.preservePermission403) return new Response(null, { status: 403 })
      throw error
    }
    const { token } = credential
    options.signal?.throwIfAborted()
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "moyai",
      "x-github-api-version": "2022-11-28",
      ...options.headers,
      authorization: `Bearer ${token}`,
    }
    if (options.body && !headers["content-type"] && !headers["Content-Type"]) {
      headers["content-type"] = "application/json"
    }
    let response: Response
    try {
      response = await this.fetcher(`https://api.github.com${path}`, {
        method,
        // Only the GitHub job log download uses a redirect. Never follow repository moves.
        redirect: options.redirect ?? (method === "GET" && /^actions\/jobs\/\d+\/logs$/.test(resource) ? "follow" : "error"),
        headers,
        body: options.body ?? undefined,
        signal: options.signal ?? AbortSignal.timeout(30_000),
      })
    } catch (error) {
      options.signal?.throwIfAborted()
      throw githubTransportError(error)
    }
    // The comment token carries only one write grant; a 403 cannot rule out the other.
    await this.checkAppPermissionResponse(response, credential, access === "comment" ? undefined : latchKey,
      access === "comment" ? required ?? "Issues: write" : required,
      options.preservePermission403, graphql)
    return response
  }

  private async checkAppPermissionResponse(response: Response, credential: RepositoryCredential,
    required?: string, fallback = required, preserve403?: boolean, graphql = false) {
    if (!githubPermissionDenialsActive() || !credential.scope || !credential.installationId) return
    if (response.ok && required) {
      const payload = (graphql ? await response.clone().json().catch(() => undefined) : undefined) as
        { data?: unknown; errors?: unknown[] } | undefined
      if (!graphql || (payload?.data != null && !payload?.errors?.length)) {
        verifyGitHubPermission(credential.scope, required, credential.installationId)
      }
    }
    if (response.status === 403) {
      const body = await response.clone().json().catch(() => undefined)
      const detail = body && typeof body === "object" && "message" in body && typeof body.message === "string" ? body.message : ""
      const permission = permissionFromResponse(response, detail, fallback)
      if (permission) {
        const denial = { scope: credential.scope, installationId: credential.installationId, permission }
        if (required) await saveGitHubPermissionDenial(denial, required)
        if (preserve403) return
        await response.body?.cancel().catch(() => {})
        throw new GitHubAppPermissionDenial(denial, { errorClass: "http", statusCode: 403 })
      }
    }
  }

  async fetchJobLogs(userId: string | undefined, repository: string, jobId: number): Promise<string | Response> {
    let response: Response
    try {
      response = await this.apiRequest(userId, `/repos/${repository}/actions/jobs/${jobId}/logs`, {
        repository, redirect: "manual", permission: "Actions: read",
      })
      if (response.ok) return await response.text()
    } catch (error) {
      if (error instanceof GitHubAccessError && error.reason !== "github_transport_error" && error.reason !== "github_timeout") throw error
      throw new GitHubAccessError("GitHub API request failed.", 502, "api_transport_error")
    }
    if (response.status < 300 || response.status >= 400) return response

    const location = response.headers.get("location")
    const url = location ? URL.parse(location) : null
    if (!url || url.protocol !== "https:" || url.username || url.password) {
      throw new GitHubAccessError("GitHub API returned an invalid job log download URL.", 502, "invalid_log_download_url",
        { errorClass: "invalid_response", statusCode: response.status })
    }

    const failure = "GitHub job log download failed."
    let download: Response
    try {
      download = await this.fetcher(url.toString(), { method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000) })
      if (download.ok) return await download.text()
    } catch {
      throw new GitHubAccessError(failure, 502, "log_download_transport_error")
    }
    throw new GitHubAccessError(failure, 502, "log_download_failed", { errorClass: "http", statusCode: download.status })
  }

  async graphql<T = unknown>(
    userId: string | undefined,
    query: string,
    variables: Record<string, unknown>,
    repository: string,
    mutation?: GraphqlWrite,
    permission?: string,
  ): Promise<T> {
    const response = await this.apiRequest(userId, "/graphql", {
      repository, graphqlMutation: mutation, permission,
      method: "POST",
      body: JSON.stringify({ query, variables }),
    })
    const payload = await this.readJson(response) as { data?: T; message?: string; errors?: Array<{ message?: string; type?: string }> }
    if (!response.ok) {
      const msg = payload?.errors?.map(e => e.message).filter(Boolean).join("; ") || `GitHub GraphQL error (${response.status})`
      const detail = typeof payload?.message === "string" ? payload.message : msg
      const error = new GitHubApiError(msg, response.status >= 400 && response.status < 500 ? response.status : 502,
        githubHttpFailureStatus(response, detail), response.status)
      error.rateLimit = githubRateLimit(response, detail)
      throw error
    }
    if (payload?.errors?.length) {
      const message = payload.errors.map(e => e.message).filter(Boolean).join("; ") || "GitHub GraphQL error"
      const type = payload.errors[0]?.type
      const failureStatus = type === "RATE_LIMITED" || /\brate limit\b/i.test(message) ? 429 : type === "FORBIDDEN" ? 403
        : type === "NOT_FOUND" ? 404 : type === "INTERNAL" ? 502 : 422
      const error = new GitHubApiError(message, 422, failureStatus, response.status)
      error.rateLimit = githubRateLimit(response, message, failureStatus === 429)
      throw error
    }
    if (payload?.data == null) throw new GitHubAccessError("GitHub returned no GraphQL data.")
    return payload.data
  }

  async gitReadAccess(userId: string | undefined, repository: string) {
    return (await this.repositoryCredential(userId, repository, "git-read")).token
  }

  private async openPullRequestsForHead(repoPath: string, credential: RepositoryCredential,
    owner: string, branch: string, base?: string) {
    const query = new URLSearchParams({ state: "open", head: `${owner}:${branch}`, per_page: "1" })
    if (base !== undefined) query.set("base", base)
    const response = await this.pullRequestStep(credential, "Pull requests: read", `${repoPath}/pulls?${query}`)
    if (!response.ok) throw await pullRequestError(response)
    return response
  }

  private async pullRequestStep(credential: RepositoryCredential, required: string, path: string, method?: string, body?: string,
    beforeRequest?: () => Promise<void>) {
    await this.checkPullRequestStepPermission(credential, required)
    await beforeRequest?.()
    const response = await this.request(path, credential.token, method, body)
    await this.checkAppPermissionResponse(response, credential, required)
    return response
  }

  private async checkPullRequestStepPermission(credential: RepositoryCredential, required: string) {
    if (!credential.scope || !credential.installationId) return
    const scope = { ...credential.scope, installationIds: [credential.installationId] }
    const cached = await cachedGitHubPermission(scope, [required])
    if (cached) throw new GitHubAppPermissionDenial(cached)
    if (required !== "Pull requests: write" || credential.permissions?.pull_requests === "write") return
    if (!githubPermissionDenialsActive()) throw githubAppPermissionError(required)
    const denial = { scope, installationId: credential.installationId, permission: required }
    await saveGitHubPermissionDenial(denial, required)
    throw new GitHubAppPermissionDenial(denial)
  }

  async sessionPullRequestStatus(userId: string, repository: string, branch: string) {
    const { repoPath, token, prUrl, owner } = await this.repositoryCredential(userId, repository, "pr-read")
    const [defaultBranch, openPullRequest] = await Promise.all([
      this.sessionDefaultBranch(repoPath, token, repository).catch(() => undefined),
      this.findSessionPullRequest(repoPath, token, owner, branch, prUrl).catch(() => undefined),
    ])
    return { defaultBranch, openPullRequest }
  }

  private async sessionDefaultBranch(repoPath: string, token: string, repository: string) {
    const response = await this.request(repoPath, token)
    if (!response.ok) throw await pullRequestError(response)
    const schema = UserRepoSchema.pick({ owner: true, name: true }).extend({ default_branch: z.string().min(1).max(255) })
    const parsed = schema.safeParse(await this.readJson(response))
    if (parsed.success && `${parsed.data.owner.login}/${parsed.data.name}`.toLowerCase() === repository.toLowerCase()) {
      return parsed.data.default_branch
    }
  }

  private async findSessionPullRequest(
    repoPath: string, token: string, owner: string, branch: string, prUrl: (number: number) => { url: string },
  ) {
    const response = await this.openPullRequestsForHead(repoPath, { token }, owner, branch)
    const parsed = z.object({
      number: z.number().int().positive(),
      base: z.object({ ref: z.string() }),
      head: z.object({ sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
    }).array().safeParse(await this.readJson(response))
    if (!parsed.success) throw new GitHubAccessError("GitHub returned invalid pull request details.")
    const pr = parsed.data[0]
    if (pr) return { ...prUrl(pr.number), baseBranch: pr.base.ref, commit: pr.head.sha }
  }

  /** The connected GitHub App's slug, whether configured by environment or in Admin Settings. */
  async appSlug(): Promise<string | null> {
    const configured = this.config.githubAppSlug?.trim()
    if (configured) return configured
    const app = this.connections.app(await this.connections.settings())
    return app?.slug ?? null
  }

  async sessionPullRequestDetails(userId: string, repository: string, prNumber: number) {
    const { repoPath, token } = await this.repositoryCredential(userId, repository, "pr-read")
    const response = await this.request(`${repoPath}/pulls/${prNumber}`, token)
    if (!response.ok) throw await pullRequestError(response)
    const parsed = z.object({
      number: z.number().int().positive(),
      state: z.enum(["open", "closed"]),
      merged: z.boolean().optional(),
      mergeable: z.boolean().nullable(),
      mergeable_state: z.string().default("unknown"),
      head: z.object({ sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
    }).safeParse(await this.readJson(response))
    if (!parsed.success || parsed.data.number !== prNumber) {
      throw new GitHubAccessError("GitHub returned invalid pull request details.")
    }
    return {
      state: parsed.data.merged ? "merged" as const : parsed.data.state,
      mergeable: parsed.data.mergeable,
      mergeableState: parsed.data.mergeable_state,
      headSha: parsed.data.head.sha,
    }
  }

  async gitWriteAccess(userId: string | undefined, repository: string, branch: string, mode: GitHubWriteMode = "user-or-app") {
    const { link, repoPath, token } = await this.repositoryCredential(userId, repository, "contents", mode)
    const response = await this.request(repoPath, token)
    if (!response.ok) throw await pullRequestError(response)
    const repo = UserRepoSchema.extend({ permissions: z.object({ push: z.boolean() }).optional() }).parse(await this.readJson(response))
    if ((link && repo.permissions?.push !== true) || repo.archived || repo.default_branch === branch
      || `${repo.owner.login}/${repo.name}`.toLowerCase() !== repository.toLowerCase()) return
    return token
  }

  private async linkedPullRequestDenial(repoPath: string, owner: string, app: AppKey | null): Promise<GitHubAccessError> {
    const guidance = "GitHub did not confirm push access to this repository for your linked account. Ask a repository maintainer to check your write access or open the pull request from your patch. Do not retry until access changes."
    const denial = new GitHubToolGuidanceError(guidance, 403, "repo_write_denied")
    if (!app) return denial

    try {
      const response = await this.request(`${repoPath}/installation`, this.appJwt(app))
      if (response.status === 404) {
        const url = new URL("/api/github/install/start", this.config.publicUrl)
        return new GitHubToolGuidanceError(`The Moyai GitHub App is not installed on this repository. Ask a Moyai administrator or the Moyai GitHub connection owner to start setup at ${url.href} and coordinate with a GitHub organization owner to add this repository to the installation.`, 403, "app_not_installed")
      }
      if (!response.ok) return denial
      const { data: installation } = InstallationSchema.safeParse(await this.readJson(response))
      if (!installation || installation.suspended_at || String(installation.app_id) !== app.id ||
          installation.account.login.toLowerCase() !== owner.toLowerCase()) return denial
      if (installation.permissions.contents !== "write") {
        const url = this.manageUrl(installation.account.login, installation.id)
        return new GitHubToolGuidanceError(`The Moyai GitHub App needs Contents: write on this repository. Ask an organization owner to grant or approve this permission: ${url}`, 403, "app_missing_contents_write")
      }
      return new GitHubToolGuidanceError(guidance, 403, "user_lacks_push")
    } catch {
      return denial
    }
  }

  async openSessionPullRequest(userId: string | undefined, input: OpenSessionPullRequest, pushBranch: (token: string) => Promise<void>,
    assertActive?: () => Promise<void>, mode: GitHubWriteMode = "user-or-app") {
    const credential = await this.repositoryCredential(userId, input.repository, "open-pr", mode)
    const { link, repoPath, token, prUrl, owner, managedApp } = credential
    // The relay resolves the same user/mode, so name the identity GitHub judged when it denies the push.
    const push = (credential: string) => pushBranch(credential).catch((error: unknown) => {
      // Only push denials from the runner; turn-expiry or rebase-fetch 403s didn't push as anyone.
      if (!(error instanceof GitHubAccessError) || error.statusCode !== 403 || !error.message.startsWith("GitHub denied the push")) throw error
      const identity = link ? `GitHub user ${link.login}` : "the GitHub App installation"
      throw new GitHubAccessError(`${error.message} (pushed to ${input.repository} as ${identity})`, 403, error.reason)
    })
    const response = await this.pullRequestStep(credential, "Metadata: read", repoPath)
    if (!response.ok) throw await pullRequestError(response)
    const parsedRepo = UserRepoSchema.extend({ permissions: z.object({ push: z.boolean() }).optional() })
      .safeParse(await this.readJson(response))
    if (!parsedRepo.success) throw new GitHubAccessError("GitHub returned invalid repository details.", 502, "invalid_github_response",
      { errorClass: "invalid_response", statusCode: response.status })
    const repo = parsedRepo.data
    if (`${repo.owner.login}/${repo.name}`.toLowerCase() !== input.repository.toLowerCase()) {
      throw new GitHubAccessError("GitHub could not find this repository. Check your access and that the GitHub App is installed on it.",
        404, "github_repository_mismatch", { errorClass: "identity_mismatch", statusCode: response.status })
    }
    if (repo.archived) {
      throw new GitHubAccessError("Your GitHub identity needs write access to a repository that is not archived.", 403, "repo_archived")
    }
    if (link && repo.permissions?.push !== true) {
      throw await this.linkedPullRequestDenial(repoPath, owner, managedApp)
    }
    const base = input.baseBranch ?? repo.default_branch
    if (input.branch === base || input.branch === repo.default_branch) {
      throw new GitHubAccessError("Create a feature branch and commit your changes before opening a pull request.", 422, "default_branch_head")
    }
    const prSchema = z.object({ number: z.number().int().positive(), base: z.object({ ref: z.string() }) })
    const body = withMoyaiPrAttribution(input.body)
    const findOpenPullRequest = async (baseFilter?: string) => {
      const response = await this.openPullRequestsForHead(repoPath, credential, repo.owner.login, input.branch, baseFilter)
      const existing = prSchema.array().safeParse(await this.readJson(response))
      if (!existing.success) throw new GitHubAccessError("GitHub returned invalid pull request details.", 502, "invalid_github_response",
        { errorClass: "invalid_response", statusCode: response.status })
      return existing.data[0]
    }
    if (input.updateExisting) {
      const existing = input.updateDescription
        ? await findOpenPullRequest(base) ?? await findOpenPullRequest()
        : await findOpenPullRequest()
      if (existing !== undefined) {
        if (input.updateDescription) {
          if (existing.base.ref !== base) {
            throw new GitHubPullRequestBaseMismatchError(existing.base.ref, base)
          }
          const patched = await this.pullRequestStep(credential, "Pull requests: write", `${repoPath}/pulls/${existing.number}`,
            "PATCH", JSON.stringify({ title: input.title, body }), async () => {
              await push(token)
              await assertActive?.()
            })
          if (!patched.ok) throw await pullRequestError(patched)
        } else {
          await push(token)
        }
        return prUrl(existing.number)
      }
    }
    if (input.baseBranch !== undefined) {
      const missingBase = (statusCode?: number) => new GitHubAccessError("The base branch does not exist in this GitHub repository.", 422,
        "base_branch_not_found", statusCode === undefined ? undefined : { errorClass: "http", statusCode })
      if (base === "." || base === "..") throw missingBase()
      const branch = await this.pullRequestStep(credential, "Contents: read", `${repoPath}/branches/${encodeURIComponent(base)}`)
      if (branch.status === 404) throw missingBase(branch.status)
      if (!branch.ok) throw await pullRequestError(branch)
      const parsedBranch = z.object({ name: z.string() }).safeParse(await this.readJson(branch))
      if (!parsedBranch.success) throw new GitHubAccessError("GitHub returned invalid branch details.", 502, "invalid_github_response",
        { errorClass: "invalid_response", statusCode: branch.status })
      if (parsedBranch.data.name !== base) throw new GitHubAccessError("The base branch does not exist in this GitHub repository.", 422,
        "base_branch_not_found", { errorClass: "identity_mismatch", statusCode: branch.status })
    }
    const created = await this.pullRequestStep(credential, "Pull requests: write", `${repoPath}/pulls`, "POST", JSON.stringify({
      title: input.title, body, head: input.branch, base, draft: input.draft ?? false,
    }), async () => {
      await push(token)
      await assertActive?.()
    })
    if (created.status === 422) {
      const validation = await created.text().catch(() => "")
      if (/pull request already exists/i.test(validation)) {
        const existing = await findOpenPullRequest(base)
        if (existing !== undefined) {
          if (input.updateDescription) {
            if (existing.base.ref !== base) {
              throw new GitHubPullRequestBaseMismatchError(existing.base.ref, base)
            }
            const patched = await this.pullRequestStep(credential, "Pull requests: write", `${repoPath}/pulls/${existing.number}`,
              "PATCH", JSON.stringify({ title: input.title, body }), assertActive)
            if (!patched.ok) throw await pullRequestError(patched)
          }
          return prUrl(existing.number)
        }
      }
      throw await pullRequestError(created, validation)
    }
    if (!created.ok) throw await pullRequestError(created)
    const result = z.object({ number: z.number().int().positive() }).safeParse(await this.readJson(created))
    if (!result.success) throw new GitHubAccessError("GitHub returned an invalid pull request response.", 502, "invalid_github_response",
      { errorClass: "invalid_response", statusCode: created.status })
    return prUrl(result.data.number)
  }

  private async repositoryAccess(userId?: string, requireContents = false, includeIdentity = requireContents): Promise<{
    token: string
    scopeLabel: string | null
    repositories: GitHubRepository[]
    scoped?: Map<string, string>
    identity?: GitIdentity
    credentialsForRunner?: RepositoryWorkspaceContext["credentialsForRunner"]
    authorization?: string
    linkedExpires?: number
    validateLocal?: () => Promise<boolean>
  }> {
    const settings = await this.connections.settings()
    const client = this.connections.client(settings)
    const link = await this.connections.token(userId, client)
    const app = this.connections.app(settings)
    const validateLocal = async (installationIds: number[] = []) => {
      if (this.connections.legacyApp && !client) return false
      const current = await this.connections.settings()
      const currentApp = this.connections.app(current)
      const currentClient = this.connections.client(current)
      const currentLink = await this.connections.link(userId, currentClient)
      if (currentApp?.id !== app?.id || currentApp?.pem !== app?.pem ||
        currentClient?.id !== client?.id || (link && currentClient?.secret !== client?.secret) ||
        installationIds.some(id => !current?.installations.some(item => item.id === id)) ||
        currentLink?.login !== link?.login || currentLink?.linkId !== link?.linkId) {
        throw this.changedRunnerAuthorization()
      }
      return currentLink?.token !== link?.token
    }
    if (link) {
      const linkedAccess = async (repositories: GitHubRepository[], token: string, installations: Installation[] = []) => ({
        token, scopeLabel: link.login, repositories,
        identity: token && includeIdentity ? await this.linkedGitIdentity(token) : undefined,
        authorization: token ? JSON.stringify(["linked", client?.id, link.login, link.linkId,
          installations.map(installationAuthorization).sort()]) : undefined,
        linkedExpires: link.expires,
        validateLocal: token ? () => validateLocal(installations.map(item => item.id)) : undefined,
      })
      if (!settings || !app || this.connections.legacyClient) {
        return linkedAccess(await this.repositoriesForUserToken(link.token), link.token)
      }
      const accessible = this.userInstallations(link.token).then(items => new Set(items.map(item => item.id)))
      const grants = await Promise.all(settings.installations.map(async item => {
        const path = `/user/installations/${item.id}/repositories`
        const hint = requireContents && userId ? JSON.stringify([userId, item.id]) : undefined
        const permission = requireContents ? this.findInstallationById(app, item.id) : undefined
        const firstPage = requireContents ? this.repositoryPage(link.token, path, 1) : undefined
        const secondPage = hint && this.multiPageCatalogs.has(hint) ? this.repositoryPage(link.token, path, 2) : undefined
        void permission?.catch(() => {})
        void firstPage?.catch(() => {})
        void secondPage?.catch(() => {})
        if (hint) this.multiPageCatalogs.delete(hint)
        if (!(await accessible).has(item.id)) return null
        const installation = permission ? await permission : await this.findInstallationById(app, item.id)
        if (installation) await this.connections.refreshOrganization(app.id, item, installation.account.login)
        if (!installation || installation.suspended_at || !hasContentsAccess(installation)) return null
        return { installation, repositories: await this.repositoriesForToken(link.token, path, installation.account.login, firstPage, secondPage, hint) }
      }))
      if (!settings.installations.length) await accessible
      const active = grants.flatMap(grant => grant?.repositories.length ? [grant] : [])
      const accessibleRepositories = active.flatMap(grant => grant.repositories)
      return linkedAccess(accessibleRepositories, accessibleRepositories.length ? link.token : "", active.map(grant => grant.installation))
    }
    if (app && this.appConfigured) {
      const speculativeBot = includeIdentity ? this.botGitIdentity(app) : undefined
      const installation = await this.findInstallation()
      if (this.legacyInstallationId !== undefined &&
        (this.legacyInstallationId !== installation?.id || installation.suspended_at || !hasContentsAccess(installation))) {
        this.evictInstallation(app, this.legacyInstallationId)
      }
      this.legacyInstallationId = installation?.id
      if (installation && !installation.suspended_at) {
        if (requireContents && !hasContentsAccess(installation)) {
          throw new GitHubAccessError("The GitHub App needs repository Contents permission. Ask your organization administrator to approve code access.")
        }
        const issued = requireContents ? await this.workspaceInstallationToken(app, installation) : undefined
        const token = issued?.token ?? await this.createInstallationToken(app, installation.id)
        const repositories = await this.installationRepositories(token, installation, requireContents)
        return {
          token, scopeLabel: this.organization,
          repositories,
          identity: includeIdentity ? ((await speculativeBot) ?? await this.botGitIdentity(app, token)) : undefined,
          authorization: JSON.stringify(["legacy", app.id, installationAuthorization(installation)]),
          validateLocal: () => validateLocal(),
          credentialsForRunner: issued ? async () => {
            const fresh = await this.refreshWorkspaceInstallationToken(app, installation, issued)
            return { env: githubEnv(fresh.token), refreshGrant: refreshGrant(app, [{ installation, issued: fresh, repositories }]) }
          } : undefined,
        }
      }
      return { token: "", scopeLabel: this.organization, repositories: [] }
    }
    if (!settings || !app) return { token: "", scopeLabel: null, repositories: [] }
    const configured = new Set(settings.installations.map(item => this.installationPrefix(app, item.id)))
    for (const [key, entry] of this.installationTokens) {
      const [appId, id] = key.split(":")
      if (appId === app.id && !configured.has(`${appId}:${id}:`)) {
        this.evictRepositoryPages(entry.token)
        this.installationTokens.delete(key)
      }
    }
    const speculativeBot = includeIdentity && settings.installations.length > 0 ? this.botGitIdentity(app) : undefined
    const grants = await Promise.all(settings.installations.map(async item => {
      const cached = requireContents ? this.cachedInstallationEntry(app, item.id) : undefined
      const speculativeFirst = cached ? this.repositoryPage(cached.issued.token, "/installation/repositories", 1, true) : undefined
      const speculativeSecond = cached ? this.repositoryPage(cached.issued.token, "/installation/repositories", 2, true) : undefined
      void speculativeFirst?.catch(() => {})
      void speculativeSecond?.catch(() => {})
      const installation = await this.refreshInstallation(app, item)
      if (!installation || installation.suspended_at || !hasContentsAccess(installation)) {
        this.evictInstallation(app, item.id)
        return null
      }
      const scope = installationScope(installation)
      const expectedKey = this.installationTokenKey(app, installation, scope)
      const issued = requireContents ? await this.workspaceInstallationToken(app, installation, scope) : undefined
      const token = issued?.token ?? await this.createInstallationToken(app, installation.id, scope)
      const reuseSpeculative = Boolean(cached && issued && expectedKey === cached.key && issued.token === cached.issued.token)
      const repositories = reuseSpeculative
        ? await this.repositoriesForToken(token, "/installation/repositories", installation.account.login, speculativeFirst, speculativeSecond, undefined, true, true)
        : await this.installationRepositories(token, installation, requireContents)
      return { installation, issued, scope, token, repositories }
    }))
    const active = grants.filter(grant => grant !== null)
    const workspaceGrants = active.flatMap(grant =>
      grant.issued && grant.repositories.length ? [{ ...grant, issued: grant.issued }] : [])
    const scoped = new Map<string, string>()
    if (requireContents) {
      for (const { repositories, token } of active) {
        for (const repo of repositories) scoped.set(repo.fullName.toLowerCase(), token)
      }
    }
    return {
      token: "", scoped,
      scopeLabel: [...new Set(active.map(grant => grant.installation.account.login))].join(", ") || null,
      repositories: active.flatMap(grant => grant.repositories),
      identity: includeIdentity && scoped.size ? ((await speculativeBot) ?? await this.botGitIdentity(app, active[0]!.token)) : undefined,
      authorization: workspaceGrants.length ? JSON.stringify(["installation", app.id,
        workspaceGrants.map(grant => installationAuthorization(grant.installation)).sort()]) : undefined,
      validateLocal: workspaceGrants.length ? () => validateLocal(workspaceGrants.map(grant => grant.installation.id)) : undefined,
      credentialsForRunner: workspaceGrants.length ? async () => {
        const fresh = await Promise.all(workspaceGrants.map(grant =>
          this.refreshWorkspaceInstallationToken(app, grant.installation, grant.issued, grant.scope)))
        const credentials = new Map<string, string>()
        for (const [index, grant] of workspaceGrants.entries()) {
          const issued = fresh[index]!
          if (needsTokenRefresh(issued.expires, this.now())) throw this.expiringInstallationToken()
          for (const repo of grant.repositories) credentials.set(repo.fullName.toLowerCase(), issued.token)
        }
        return { env: githubEnv("", credentials), scopedSecrets: [...new Set(credentials.values())],
          refreshGrant: refreshGrant(app, workspaceGrants.map((grant, index) => ({ ...grant, issued: fresh[index]! }))) }
      } : undefined,
    }
  }

  private readonly botIdentities = new Map<string, GitIdentity>()

  /** The commit identity for a linked user grant: their id-based noreply address. Best-effort. */
  private async linkedGitIdentity(token: string): Promise<GitIdentity | undefined> {
    try {
      const response = await this.request("/user", token)
      if (!response.ok) return
      const account = GitHubAccountSchema.safeParse(await this.readJson(response))
      return account.success ? noreplyIdentity(account.data) : undefined
    } catch {
      return
    }
  }

  /** The commit identity for an app grant: the app's bot user, whose id differs from the App id and the installation id.
   *  Called without a token for a speculative unauthenticated lookup; called with a token for the authenticated fallback.
   *  Both paths share the same validation and per-app cache. Best-effort. */
  private async botGitIdentity(app: AppKey, token?: string): Promise<GitIdentity | undefined> {
    const key = `${app.id}:${app.slug}`
    const cached = this.botIdentities.get(key)
    if (cached) return cached
    const login = `${app.slug}[bot]`
    try {
      const response = await this.request(`/users/${encodeURIComponent(login)}`, token)
      if (!response.ok) return
      const account = BotAccountSchema.safeParse(await this.readJson(response))
      if (!account.success || account.data.type !== "Bot" || account.data.login.toLowerCase() !== login.toLowerCase()) return
      const identity = noreplyIdentity(account.data)
      this.botIdentities.set(key, identity)
      return identity
    } catch {
      return
    }
  }

  /** Check current permissions and credentials for each turn, including warm resumes. */
  async workspaceContext(userId?: string): Promise<RepositoryWorkspaceContext> {
    const authorizationStartedAt = this.now()
    const access = await this.repositoryAccess(userId, true)
    const { repositories, token, scopeLabel, scoped, identity } = access
    const identityEnv: Record<string, string> = identity ? { [gitIdentityKey]: JSON.stringify(identity) } : {}
    const scopedSecrets = scoped ? [...new Set(scoped.values())] : []
    const app = repositories.length ? this.connections.app(await this.connections.settings()) : undefined
    const coAuthor = app && identity?.name.toLowerCase() === `${app.slug}[bot]`.toLowerCase()
      ? identity
      : app && token && identity ? await this.botGitIdentity(app, token) : undefined
    const revalidate = async () => {
      const linkedTokenChanged = await access.validateLocal?.()
      if (this.now() - authorizationStartedAt < runnerGitHubAuthorizationMaxAgeMs &&
        !linkedTokenChanged && !needsTokenRefresh(access.linkedExpires, this.now())) return access
      const current = await this.repositoryAccess(userId, true, false)
      if (current.authorization !== access.authorization ||
        repositoryAuthorization(current.repositories) !== repositoryAuthorization(repositories) ||
        needsTokenRefresh(current.linkedExpires, this.now()) || await current.validateLocal?.()) {
        throw this.changedRunnerAuthorization()
      }
      return current
    }
    return {
      promptPrefix: repositories.length ? [
        "[Moyai organization repositories]",
        "Use .moyai/repositories.json at the workspace root to find authorized repos. Reuse checkouts. For new GitHub checkouts, use git clone --filter=blob:none with the catalog HTTPS URL into repositories/<owner>/<name> and keep origin on that URL. Uncached history needs the relay.",
        'After installing dependencies or building, you may declare regenerable outputs in the workspace-root .moyai/disposable-outputs.json: {"uv":["workspace/relative/project"],"cargo":["workspace/relative/crate"]} (use "." for the root). Checkpoints omit the declared default .venv or target when the project has its lockfile and manifest. After restore, use the notice to regenerate what you need: run uv sync --frozen or cargo build --locked in the corresponding project. Declare only outputs you generated and verified contain no user work.',
        "Questions and reviews are read-only. When the current requester asks for code or docs changes, open or update a PR by default using their linked GitHub account.",
        "Use a task branch off the requested base or the default branch. Before publishing an existing branch, fetch it and bring any remote commits into your local branch without force-pushing. Commit locally, then call the open_pull_request tool on the moyai MCP server with the repository, branch name, current HEAD commit SHA, title, and body. The tool pushes the branch and opens a ready-for-review PR; an existing open PR for that head is reused automatically.",
        "Keep any configured Git author identity. If none is configured, use Moyai <moyai@users.noreply.github.com> for the commit without changing global Git settings.",
        `Attribute the work to Moyai, not the coding harness: these lines replace any harness attribution defaults, such as Claude Code or Codex lines.${
          coAuthor ? ` End commit messages with "Co-Authored-By: ${coAuthor.name} <${coAuthor.email}>".` : ""
        } End pull request descriptions with "${MOYAI_PR_ATTRIBUTION}".`,
        "Never push without GitHub authorization or to the base or default branch. Keep local-only changes local. If asked for no PR, push only if explicitly requested.",
        localHandoffInstructions,
        "To open a pull request from a local branch, use open_pull_request on the moyai MCP server. You also have structured github_* MCP tools (PRs, reviews, threads, checks, CI logs, issues, labels, repos, branch protection, releases, workflows) and an authenticated gh CLI backed by the server-side GitHub API relay.",
        "Keep PR descriptions brief and high-signal for a reviewer who has not seen the diff: state what changed, why, how it was verified, and any unverified gaps.",
        "Every PR that changes behavior needs an Evidence section, gathered before you call open_pull_request. For a visible change, include before and after screenshots, or a recording for a flow or timing issue. Otherwise, include the exact command and its real output before and after. A passing test count or a sentence saying it was checked is not evidence. If you could not capture something, say what and why in that section. When follow-up commits leave the description unchanged, post new evidence with github_comment_on_pr.",
        "Put visual evidence on the PR itself. Publish each capture with a configured artifact or file-sharing tool, then embed the image, or link the page if it cannot be embedded, with a one-line caption. If the tool does not accept video, publish key frames and share the recording in the conversation. Published pages may start private. Widen access only for captures with no private data: redact or retake the rest, or keep them private and say so on the PR. Then share with the narrowest audience you know includes the reviewers. If a team or organization share is unavailable or may leave reviewers out, share with all signed-in users. Make a page public only if the owner asks. Point to the session's Computer panel only when no sharing tool is available, or publishing or sharing failed, and say so. Do not commit screenshots to the branch. Also share captured screenshots or recordings in the conversation alongside the PR link.",
        "Link the PR and any verified preview from CI or deployments. If blocked, say why and what remains local.",
        "When the session owner explicitly asks you to update an existing PR's title and body, call open_pull_request with updateDescription: true, preserving any PR template sections. Omit updateDescription when only pushing follow-up commits.",
        "[/Moyai organization repositories]",
      ].map(line => identity && line.startsWith("Keep any configured Git author identity.")
        ? `Use the granted Git author and committer identity, ${identity.name} <${identity.email}>, for commits. It takes precedence over saved Git identity settings for this turn; do not set a competing identity or change persistent Git settings.`
        : line).join("\n") : "",
      repositories: repositories.map(repo => repo.fullName),
      // Overwrite a restored catalog even after access is removed, without persisting credentials.
      workspaceFiles: { ".moyai/repositories.json": JSON.stringify({ organization: scopeLabel, repositories }, null, 2) + "\n" },
      env: { ...githubEnv(token, scoped), ...identityEnv },
      ...(access.authorization ? {
        revalidate: async () => { await revalidate() },
        credentialsForRunner: async () => {
          const current = await revalidate()
          const credentials = current.credentialsForRunner ? await current.credentialsForRunner() : {
            env: githubEnv(current.token, current.scoped),
            scopedSecrets: current.scoped ? [...new Set(current.scoped.values())] : undefined,
          }
          return { ...credentials, env: { ...credentials.env, ...identityEnv } }
        },
      } : {}),
      ...(scopedSecrets.length ? { scopedSecrets } : {}),
    }
  }

  turnRefresh(binding: TurnBinding, grant: RefreshGrant) {
    if (!this.turnCredentials || !Object.keys(grant.scopes).length) return undefined
    return {
      capability: this.turnCredentials.seal(refreshPurpose, { ...binding, scopes: grant.scopes, ...turnGrantExpiry(this.now()) }),
      expiresAt: grant.expiresAt,
      repositories: Object.keys(grant.scopes),
    }
  }

  async refreshTurnCredential(capability: string, repository: string) {
    const access = this.turnCredentials?.open<TurnBinding & { scopes: Record<string, RefreshScope>; expires: number; renews?: true }>(refreshPurpose, capability)
    if (!access || !Object.hasOwn(access.scopes, repository)) return null
    const scope = access.scopes[repository]!
    const active = async () => {
      const run = await this.store.getRun(access.runId)
      const session = run && await this.store.getSession(run.sessionId)
      return run?.status === "running" && !run.finishedAt && run.sessionId === access.sessionId &&
        run.writerEpoch === access.writerEpoch && run.sandboxId === access.sandboxId &&
        session?.writerEpoch === access.writerEpoch && session.sandboxId === access.sandboxId && run.initiatorUserId === access.userId &&
        (!usesDirectory(this.config) || await isActiveDirectoryUser(this.store, access.userId)) && await unexpiredGrant(this.store, access, this.now())
    }
    if (!await active()) return null
    const currentApp = async () => {
      const settings = await this.connections.settings()
      const app = this.connections.app(settings)
      if (app?.id !== scope.appId || (!this.connections.legacyApp && !settings?.installations.some(item => item.id === scope.installationId))
        || await this.connections.link(access.userId, this.connections.client(settings))) return null
      return app
    }
    const app = await currentApp()
    if (!app) return null
    const installed = await this.request(`/repos/${repository}/installation`, this.appJwt(app))
    const parsed = installed.ok ? InstallationSchema.safeParse(await this.readJson(installed)) : null
    if (!parsed?.success || parsed.data.suspended_at || String(parsed.data.app_id) !== app.id ||
        installationAuthorization(parsed.data) !== scope.authorization) return null
    const credential = await this.mintInstallationToken(app, scope.installationId, {
      repository_ids: [scope.repositoryId], permissions: { contents: "read" },
    })
    const checked = await this.repositoriesForToken(credential.token, "/installation/repositories", parsed.data.account.login)
    if (checked.length !== 1 || checked[0]?.fullName.toLowerCase() !== repository || Number(checked[0].id) !== scope.repositoryId) return null
    return (await currentApp())?.pem === app.pem && await active() ? { token: credential.token, expiresAt: credential.expires } : null
  }

  private changedRunnerAuthorization(): GitHubAccessError {
    return new GitHubAccessError("Your GitHub repository authorization changed. Try the turn again.", 403)
  }

  private async repositoriesForUserToken(token: string): Promise<GitHubRepository[]> {
    const repositories = new Map<string, GitHubRepository>()
    for (let page = 1; page <= 5; page++) {
      const response = await this.request(
        `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`,
        token,
      )
      if (!response.ok) {
        const detail = response.status === 403 ? await response.text().catch(() => "") : ""
        throw new GitHubPageHttpError(`Authorized GitHub repositories could not be loaded (${response.status}). Try again shortly.`,
          response.status, githubHttpFailureStatus(response, detail) === 429)
      }
      const parsed = z.array(UserRepoSchema).safeParse(await this.readJson(response))
      if (!parsed.success) {
        throw new GitHubAccessError("GitHub returned an invalid repository list. Try again shortly.")
      }
      for (const repository of parsed.data) {
        const fullName = `${repository.owner.login}/${repository.name}`
        const htmlUrl = `https://github.com/${encodeURIComponent(repository.owner.login)}/${encodeURIComponent(repository.name)}`
        repositories.set(String(repository.id), {
          id: String(repository.id), name: repository.name, fullName,
          description: repository.description ?? "", htmlUrl, cloneUrl: `${htmlUrl}.git`,
          defaultBranch: repository.default_branch, private: repository.private, archived: repository.archived,
        })
      }
      if (parsed.data.length < 100) break
    }
    return [...repositories.values()].sort((a, b) => a.fullName.localeCompare(b.fullName))
  }

  private appJwt(app: Pick<AppKey, "id" | "pem">, context: "setup" | "runtime" = "runtime"): string {
    const now = Math.floor(this.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: app.id })).toString("base64url")
    const unsigned = `${header}.${payload}`
    try {
      const key = createPrivateKey(app.pem.replace(/\\n/g, "\n"))
      if (key.asymmetricKeyType !== "rsa") throw new Error("Expected RSA key")
      return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`
    } catch {
      if (context === "setup") {
        throw new GitHubAccessError("GitHub App credentials are invalid. Check the private key.", 400)
      }
      throw new GitHubAccessError("GitHub App credentials are invalid. Ask your deployment administrator to check the App ID and private key.")
    }
  }

  private async verifyClientSecret(clientId: string, clientSecret: string): Promise<void> {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64")
    const response = await this.request(
      `/applications/${encodeURIComponent(clientId)}/token`, basic, "POST",
      JSON.stringify({ access_token: randomBytes(20).toString("hex") }), "Basic",
    )
    if (response.status === 401) {
      throw new GitHubAccessError("GitHub rejected the app credentials. Check the client secret.", 400)
    }
    // GitHub returns 404 for a nonexistent token after authenticating the app.
    if (response.status !== 404) {
      throw new GitHubAccessError("GitHub could not verify the app client secret. Try again shortly.")
    }
  }

  private evictRepositoryPages(token: string | undefined): void {
    if (token) this.repositoryPages.evictScope(token)
  }

  private evictToken(token: string | undefined): void {
    this.evictRepositoryPages(token)
    for (const [key, entry] of this.installationTokens) {
      if (entry.token === token) this.installationTokens.delete(key)
    }
  }

  private async request(
    path: string, token?: string, method = "GET", body = "{}", authScheme = "Bearer", noEvict = false,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    try {
      const response = await this.fetcher(`https://api.github.com${path}`, {
        method,
        redirect: "error",
        headers: {
          accept: "application/vnd.github+json",
          ...(token !== undefined ? { authorization: `${authScheme} ${token}` } : {}),
          "x-github-api-version": "2026-03-10",
          "user-agent": "Moyai",
          ...(method === "POST" || method === "PATCH" ? { "content-type": "application/json" } : {}),
          ...extraHeaders,
        },
        ...(method === "POST" || method === "PATCH" ? { body } : {}),
        signal: AbortSignal.timeout(10_000),
      })
      if (!noEvict && (response.status === 401 || response.status === 403)) {
        this.evictToken(token)
      }
      return response
    } catch (error) {
      throw githubTransportError(error)
    }
  }

  private async findInstallation(): Promise<Installation | null> {
    return withSpan("moyai.github.find_installation", { "moyai.github.organization": this.organization ?? "" }, async () => {
      const asked = Date.now()
      const response = await this.request(`/orgs/${encodeURIComponent(this.organization!)}/installation`, this.appJwt(this.connections.legacyApp!))
      if (response.status === 404) return null
      if (!response.ok) throw new GitHubAccessError(`GitHub repository access could not be checked (${response.status}). Ask your organization administrator to check the app installation.`,
        502, undefined, { errorClass: "http", statusCode: response.status })
      const parsed = InstallationSchema.safeParse(await this.readJson(response))
      if (!parsed.success || parsed.data.account.login.toLowerCase() !== this.organization!.toLowerCase()
        || String(parsed.data.app_id) !== this.config.githubAppId!.trim()) {
        throw new GitHubAccessError("GitHub returned an installation outside the configured organization or app.")
      }
      this.rememberInstallation(this.connections.legacyApp!, parsed.data, asked)
      return parsed.data
    })
  }

  private matchesOrganization(login: string): boolean {
    return !this.organization || login.toLowerCase() === this.organization.toLowerCase()
  }

  private async appInstallations(app: AppKey): Promise<Installation[]> {
    const jwt = this.appJwt(app)
    const installations = new Map<number, Installation>()
    for (let page = 1; ; page++) {
      const response = await this.request(`/app/installations?per_page=100&page=${page}`, jwt)
      const parsed = response.ok ? AppInstallationsSchema.safeParse(await this.readJson(response)) : null
      if (!parsed?.success) throw new GitHubAccessError("GitHub App installations could not be loaded. Try again shortly.",
        502, response.ok ? "invalid_github_response" : undefined,
        { errorClass: response.ok ? "invalid_response" : "http", statusCode: response.status })
      for (const item of parsed.data) {
        if (item.account?.type !== "Organization" || !item.account.login ||
          String(item.app_id) !== app.id || !this.matchesOrganization(item.account.login)) continue
        installations.set(item.id, { ...item, account: { login: item.account.login, type: "Organization" } })
      }
      if (parsed.data.length < 100) return [...installations.values()].sort((a, b) => a.id - b.id)
      if (page >= 10_000) throw new GitHubAccessError("The GitHub App installations could not be loaded completely.")
    }
  }

  private async refreshInstallation(app: AppKey, stored: Install): Promise<Installation | null> {
    const installation = await this.findInstallationById(app, stored.id)
    if (installation) await this.connections.refreshOrganization(app.id, stored, installation.account.login)
    return installation
  }

  private async findInstallationById(app: AppKey, id: number): Promise<Installation | null> {
    return withSpan("moyai.github.installation_check", { "moyai.github.installation_id": id }, async () => {
      const asked = Date.now()
      const response = await this.request(`/app/installations/${id}`, this.appJwt(app))
      if (response.status === 404) return null
      if (!response.ok) throw new GitHubAccessError("GitHub repository access could not be checked. Try again shortly.",
        502, undefined, { errorClass: "http", statusCode: response.status })
      const parsed = InstallationSchema.safeParse(await this.readJson(response))
      if (!parsed.success || parsed.data.id !== id || String(parsed.data.app_id) !== app.id ||
        !this.matchesOrganization(parsed.data.account.login)) return null
      this.rememberInstallation(app, parsed.data, asked)
      return parsed.data
    })
  }

  private async createInstallationToken(app: AppKey, installationId: number, scope?: {
    repository_ids?: number[]; repositories?: string[]; permissions: Record<string, string>
  }): Promise<string> {
    return (await this.mintInstallationToken(app, installationId, scope)).token
  }

  private installationPrefix(app: AppKey, installationId: number): string {
    return `${app.id}:${installationId}:`
  }

  private installationTokenKey(app: AppKey, installation: Installation, scope?: InstallationScope): string {
    const prefix = this.installationPrefix(app, installation.id)
    const permissions = scope?.permissions ?? installation.permissions
    return prefix + (scope ? "scoped:" : "default:") + permissionKey(permissions)
  }

  private cachedInstallationEntry(app: AppKey, installationId: number): { key: string; issued: InstallationToken } | undefined {
    const prefix = this.installationPrefix(app, installationId)
    for (const [key, issued] of this.installationTokens) {
      if (key.startsWith(prefix) && !needsTokenRefresh(issued.expires, this.now())) {
        return { key, issued }
      }
    }
  }

  private evictInstallation(app: AppKey, installationId: number): void {
    const prefix = this.installationPrefix(app, installationId)
    for (const [key, entry] of this.installationTokens) {
      if (key.startsWith(prefix)) {
        this.evictRepositoryPages(entry.token)
        this.installationTokens.delete(key)
      }
    }
  }

  private async workspaceInstallationToken(app: AppKey, installation: Installation, scope?: InstallationScope): Promise<InstallationToken> {
    const prefix = this.installationPrefix(app, installation.id)
    const key = this.installationTokenKey(app, installation, scope)
    for (const [existingKey, entry] of this.installationTokens) {
      if (existingKey !== key && existingKey.startsWith(prefix)) {
        this.evictRepositoryPages(entry.token)
        this.installationTokens.delete(existingKey)
      }
    }
    const existing = this.installationTokens.get(key)
    if (existing && !needsTokenRefresh(existing.expires, this.now())) return existing
    this.installationTokens.delete(key)
    const issued = await this.mintInstallationToken(app, installation.id, scope)
    if (!needsTokenRefresh(issued.expires, this.now())) {
      if (this.installationTokens.size >= installationTokenCacheLimit) {
        this.installationTokens.delete(this.installationTokens.keys().next().value!)
      }
      this.installationTokens.set(key, issued)
    }
    return issued
  }

  private expiringInstallationToken(): GitHubAccessError {
    return new GitHubAccessError("GitHub repository credentials expire too soon. Try again shortly.")
  }

  private async refreshWorkspaceInstallationToken(app: AppKey, installation: Installation, issued: InstallationToken, scope?: InstallationScope): Promise<InstallationToken> {
    if (!needsTokenRefresh(issued.expires, this.now())) return issued
    const settings = scope ? await this.connections.settings() : null
    const currentApp = this.connections.app(settings)
    let current: Installation | null = null
    if (currentApp?.id === app.id && currentApp.pem === app.pem) {
      if (!scope) current = await this.findInstallation()
      else if (settings?.installations.some(item => item.id === installation.id)) {
        current = await this.findInstallationById(app, installation.id)
      }
    }
    if (!current || current.id !== installation.id || current.suspended_at || !hasContentsAccess(current)
      || current.account.login.toLowerCase() !== installation.account.login.toLowerCase()
      || permissionKey(scope ? installationScope(current).permissions : current.permissions)
        !== permissionKey(scope?.permissions ?? installation.permissions)) {
      this.evictInstallation(app, installation.id)
      throw new GitHubAccessError("Your GitHub App installation authorization changed. Try the turn again.", 403)
    }
    const fresh = await this.workspaceInstallationToken(app, current, scope)
    if (needsTokenRefresh(fresh.expires, this.now())) throw this.expiringInstallationToken()
    return fresh
  }

  private async mintInstallationToken(app: AppKey, installationId: number, scope?: {
    repository_ids?: number[]; repositories?: string[]; permissions: Record<string, string>
  }): Promise<{ token: string; expires: number }> {
    return withSpan("moyai.github.create_installation_token", { "moyai.github.installation_id": installationId }, async () => {
      const response = await this.request(`/app/installations/${installationId}/access_tokens`, this.appJwt(app), "POST", JSON.stringify(scope))
      if (!response.ok) throw new GitHubAccessError(`GitHub repository credentials could not be issued (${response.status}). Ask your organization administrator to check the app installation.`,
        502, "github_installation_token_failed", { errorClass: "http", statusCode: response.status })
      const parsed = z.object({ token: z.string().min(1), expires_at: z.string().datetime() }).safeParse(await this.readJson(response))
      if (!parsed.success || Date.parse(parsed.data.expires_at) <= this.now()) {
        throw new GitHubAccessError("GitHub returned invalid repository credentials. Try again shortly.", 502, "invalid_github_response",
          { errorClass: "invalid_response", statusCode: response.status })
      }
      return { token: parsed.data.token, expires: Date.parse(parsed.data.expires_at) }
    })
  }

  private installationRepositories(token: string, installation: Installation, parallel: boolean) {
    const path = "/installation/repositories"
    if (!parallel) return this.repositoriesForToken(token, path, installation.account.login)
    const first = this.repositoryPage(token, path, 1)
    const second = this.repositoryPage(token, path, 2, true)
    void second.catch(() => {})
    return this.repositoriesForToken(token, path, installation.account.login, first, second, undefined, true)
  }

  private async repositoryPage(token: string, path: string, page: number, noEvict = false) {
    return withSpan("moyai.github.repositories.page", { "moyai.github.page": page }, async span => {
      const { value, cacheHit } = await this.repositoryPages.read(token, `${path}\0${page}`, async validator => {
        const response = await this.request(
          `${path}?per_page=100&page=${page}`, token, "GET", "{}", "Bearer", noEvict,
          validator ? { "if-none-match": validator } : undefined,
        )
        if (response.status === 304 && validator) return null
        if (!response.ok) {
          const detail = response.status === 403 ? await response.text().catch(() => "") : ""
          throw new GitHubPageHttpError(
            `Authorized GitHub repositories could not be loaded (${response.status}). Try again shortly.`,
            response.status, githubHttpFailureStatus(response, detail) === 429,
          )
        }
        const parsed = RepositoryPageSchema.safeParse(await this.readJson(response))
        if (!parsed.success) throw new GitHubAccessError("GitHub returned an invalid repository list. Try again shortly.")
        return {
          value: { repositories: parsed.data.repositories, link: response.headers.get("link") },
          validator: response.headers.get("etag"),
        }
      })
      if (cacheHit) span.setAttribute("moyai.github.cache_hit", true)
      span.setAttribute("moyai.github.repository_count", value.repositories.length)
      return value
    })
  }

  private async repositoriesForToken(
    token: string, path: string, organization: string, firstPage?: ReturnType<GitHubAccess["repositoryPage"]>,
    secondPage?: ReturnType<GitHubAccess["repositoryPage"]>, hint?: string, deferSecondPageEviction = false,
    deferFirstPageEviction = false,
  ): Promise<GitHubRepository[]> {
    return withSpan("moyai.github.repositories", { "moyai.github.organization": organization }, async (span) => {
      const repositories = new Map<string, GitHubRepository>()
      const pending = new Map<number, ReturnType<GitHubAccess["repositoryPage"]>>()
      if (secondPage) pending.set(2, secondPage)
      let lastPage: number | undefined
      let pages = 0
      for (let page = 1; ; page++) {
        let result: Awaited<ReturnType<GitHubAccess["repositoryPage"]>>
        try {
          result = await (page === 1 && firstPage ? firstPage : pending.get(page) ?? this.repositoryPage(token, path, page))
        } catch (err) {
          if (((deferFirstPageEviction && page === 1 && firstPage) || (deferSecondPageEviction && page === 2 && pending.has(page)))
            && err instanceof GitHubPageHttpError && (err.httpStatus === 401 || err.httpStatus === 403)) {
            this.evictToken(token)
          }
          throw err
        }
        pending.delete(page)
        pages = page
        span.setAttribute("moyai.github.page_count", page)
        if (page === 1 && firstPage) lastPage = lastRepositoryPage(result.link, path)
        for (const repository of result.repositories) {
          if (repository.owner.login.toLowerCase() !== organization.toLowerCase()) {
            throw new GitHubAccessError("GitHub returned a repository outside the configured organization.")
          }
          const fullName = `${repository.owner.login}/${repository.name}`
          const htmlUrl = `https://github.com/${encodeURIComponent(repository.owner.login)}/${encodeURIComponent(repository.name)}`
          repositories.set(String(repository.id), {
            id: String(repository.id), name: repository.name, fullName,
            description: repository.description ?? "", htmlUrl, cloneUrl: `${htmlUrl}.git`,
            defaultBranch: repository.default_branch, private: repository.private, archived: repository.archived,
          })
        }
        if (result.repositories.length < 100) break
        if (page >= maxRepositoryPages) throw new GitHubAccessError("The GitHub repository list could not be loaded completely. Ask your deployment administrator to investigate.")
        if (lastPage && page < lastPage) {
          for (let next = page + 1; next <= Math.min(lastPage, page + repositoryPageConcurrency); next++) {
            if (pending.has(next)) continue
            const request = this.repositoryPage(token, path, next)
            void request.catch(() => {})
            pending.set(next, request)
          }
        }
      }
      if (hint && pages > 1) {
        if (this.multiPageCatalogs.size >= 1024) this.multiPageCatalogs.delete(this.multiPageCatalogs.values().next().value!)
        this.multiPageCatalogs.add(hint)
      }
      span.setAttribute("moyai.github.repository_count", repositories.size)
      return [...repositories.values()].sort((a, b) => a.fullName.localeCompare(b.fullName))
    })
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json()
    } catch {
      throw new GitHubAccessError("GitHub returned an unreadable response. Try again shortly.", 502, "invalid_github_response",
        { errorClass: "invalid_response", statusCode: response.status })
    }
  }
}

async function pullRequestError(response: Response, validation = "") {
  const upstream = { errorClass: "http" as const, statusCode: response.status }
  let status = githubHttpFailureStatus(response, "")
  let detail = ""
  if (response.status === 403 || response.status === 429) {
    detail = await response.text().catch(() => "")
    status = githubHttpFailureStatus(response, detail)
  }
  switch (status) {
    case 401: return new GitHubToolGuidanceError("GitHub authorization expired or was revoked. Reconnect your GitHub account in Settings.", 403, "github_auth_expired", upstream)
    case 403: return new GitHubToolGuidanceError("GitHub denied access. Check your repository write access and the GitHub App permissions.", 403, "github_access_denied", upstream)
    case 404: return new GitHubToolGuidanceError("GitHub could not find this repository. Check your access and that the GitHub App is installed on it.", 404, "repo_not_found", upstream)
    case 429: return new GitHubToolGuidanceError(
      githubRateLimitHint(githubRateLimit(response, detail), "GitHub rate limit reached. Try again shortly."), 429, "github_rate_limited", upstream)
    case 422: {
      if (/no commits between/i.test(validation)) {
        return new GitHubToolGuidanceError("There are no commits to open a pull request with. Commit changes on your branch first.", 422, "no_commits", upstream)
      }
      if (/pull request already exists/i.test(validation)) {
        return new GitHubToolGuidanceError("A pull request is already open for this branch on GitHub.", 422, "pr_already_exists", upstream)
      }
      return new GitHubToolGuidanceError("GitHub could not open the pull request. Check the branch, its commits, and the pull request title.", 422, "github_validation_failed", upstream)
    }
    default: return new GitHubToolGuidanceError("GitHub could not complete the pull request request. Try again shortly.", 502, "github_api_error", upstream)
  }
}

function permission(value: string | undefined): "none" | "read" | "write" {
  return value === "read" || value === "write" ? value : "none"
}

function hasContentsAccess(installation: Installation): boolean {
  return permission(installation.permissions.contents) !== "none"
}

function installationPermissions(installation: Installation): NonNullable<GitHubStatus["permissions"]> {
  return {
    contents: permission(installation.permissions.contents),
    pullRequests: permission(installation.permissions.pull_requests),
  }
}
