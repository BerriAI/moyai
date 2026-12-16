import { createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual } from "node:crypto"
import { z } from "zod"
import type { GitHubRepository, GitHubStatus } from "@moyai/shared"
import type { AppConfig } from "./config.js"
import type { Store } from "./db/store.js"
import { SecretBox } from "./workspace/messages.js"

const OAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  scope: z.string().optional(),
})

const OAuthUserSchema = z.object({
  login: z.string().min(1),
})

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

const RepositoryPageSchema = z.object({
  repositories: z.array(z.object({
    id: z.number().int().positive(),
    name: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
    owner: z.object({ login: z.string() }),
    description: z.string().nullable(),
    default_branch: z.string(),
    private: z.boolean(),
    archived: z.boolean(),
  })),
})

export class GitHubAccessError extends Error {
  constructor(message: string, readonly statusCode = 502) {
    super(message)
  }
}

export interface RepositoryWorkspaceContext {
  promptPrefix: string
  workspaceFiles: Record<string, string>
  env: Record<string, string>
}

/** Supports per-user GitHub OAuth (User App) or single-org GitHub App installation. */
export class GitHubAccess {
  private readonly userTokens = new Map<string, { accessToken: string; login: string }>()
  private readonly box: SecretBox
  private loadedFromStore = false

  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly store?: Pick<Store, "getSetting" | "setSetting">,
  ) {
    this.box = new SecretBox(config.sessionSecret)
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loadedFromStore || !this.store) return
    this.loadedFromStore = true
    try {
      const raw = await this.store.getSetting("github_oauth_tokens")
      if (!raw) return
      const parsed = this.box.open<Record<string, { accessToken: string; login: string }>>("github-oauth", raw)
      if (!parsed || typeof parsed !== "object") return
      for (const [uid, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.accessToken === "string" && typeof entry.login === "string") {
          this.userTokens.set(uid, { accessToken: entry.accessToken, login: entry.login })
        }
      }
    } catch {
      // Ignore corrupt or rotated encrypted entries
    }
  }

  private async persistTokens(): Promise<void> {
    if (!this.store) return
    const payload = Object.fromEntries(this.userTokens.entries())
    await this.store.setSetting("github_oauth_tokens", this.box.seal("github-oauth", payload))
  }

  get appConfigured(): boolean {
    return Boolean(this.config.githubOrganization?.trim() && this.config.githubAppId?.trim()
      && this.config.githubAppSlug?.trim() && this.config.githubAppPrivateKey?.trim())
  }

  get oauthConfigured(): boolean {
    return Boolean(
      this.config.githubUserAppClientId?.trim() && this.config.githubUserAppClientSecret?.trim(),
    )
  }

  get configured(): boolean {
    return this.appConfigured || this.oauthConfigured
  }

  get organization(): string | null {
    return this.config.githubOrganization?.trim() || null
  }

  organizationForUser(userId?: string): string | null {
    if (userId) {
      const oauth = this.userTokens.get(userId)
      if (oauth) return oauth.login
    }
    return this.organization
  }

  authorizeUrl(userId: string, origin: string): string {
    if (!this.oauthConfigured) {
      throw new GitHubAccessError("GitHub OAuth is not configured.", 400)
    }
    const state = this.signOAuthState(userId)
    const redirectUri = new URL("/api/github/oauth/callback", origin).toString()
    const params = new URLSearchParams({
      client_id: this.config.githubUserAppClientId!.trim(),
      redirect_uri: redirectUri,
      state,
    })
    return `https://github.com/login/oauth/authorize?${params.toString()}`
  }

  async handleOAuthCallback(code: string, state: string, origin: string): Promise<{ userId: string; login: string }> {
    if (!this.oauthConfigured) {
      throw new GitHubAccessError("GitHub OAuth is not configured.", 400)
    }
    const userId = this.verifyOAuthState(state)
    const redirectUri = new URL("/api/github/oauth/callback", origin).toString()
    let tokenRes: Response
    try {
      tokenRes = await this.fetcher("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": "Moyai",
        },
        body: JSON.stringify({
          client_id: this.config.githubUserAppClientId!.trim(),
          client_secret: this.config.githubUserAppClientSecret!.trim(),
          code,
          redirect_uri: redirectUri,
        }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      throw new GitHubAccessError("GitHub OAuth token exchange could not be reached. Try again shortly.")
    }
    if (!tokenRes.ok) {
      throw new GitHubAccessError(`GitHub OAuth token exchange failed (${tokenRes.status}).`)
    }
    const tokenJson = (await this.readJson(tokenRes)) as Record<string, unknown>
    if (typeof tokenJson.error === "string") {
      throw new GitHubAccessError(
        `GitHub OAuth error: ${typeof tokenJson.error_description === "string" ? tokenJson.error_description : tokenJson.error}`,
        400,
      )
    }
    const parsedToken = OAuthTokenResponseSchema.safeParse(tokenJson)
    if (!parsedToken.success) {
      throw new GitHubAccessError("GitHub returned an invalid OAuth token response.")
    }
    const userRes = await this.request("/user", parsedToken.data.access_token)
    if (!userRes.ok) {
      throw new GitHubAccessError(`Could not load GitHub user profile (${userRes.status}).`)
    }
    const parsedUser = OAuthUserSchema.safeParse(await this.readJson(userRes))
    if (!parsedUser.success) {
      throw new GitHubAccessError("GitHub returned an invalid user profile.")
    }
    await this.ensureLoaded()
    this.userTokens.set(userId, {
      accessToken: parsedToken.data.access_token,
      login: parsedUser.data.login,
    })
    await this.persistTokens()
    return { userId, login: parsedUser.data.login }
  }

  async disconnect(userId: string): Promise<void> {
    await this.ensureLoaded()
    this.userTokens.delete(userId)
    await this.persistTokens()
  }

  async status(userId?: string): Promise<GitHubStatus> {
    await this.ensureLoaded()
    if (this.oauthConfigured && !this.appConfigured) {
      const token = userId ? this.userTokens.get(userId) : undefined
      const clientId = this.config.githubUserAppClientId!.trim()
      return {
        configured: true,
        organization: token?.login ?? this.organization ?? "GitHub",
        installed: Boolean(token),
        suspended: false,
        installUrl: "/api/github/oauth/start",
        manageUrl: token ? `https://github.com/settings/connections/applications/${encodeURIComponent(clientId)}` : null,
        repositorySelection: token ? "all" : null,
        permissions: token ? { contents: "write", pullRequests: "write" } : null,
      }
    }

    const base: GitHubStatus = {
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
      manageUrl: `https://github.com/organizations/${encodeURIComponent(installation.account.login)}/settings/installations/${installation.id}`,
      repositorySelection: installation.repository_selection,
      permissions: {
        contents: permission(installation.permissions.contents),
        pullRequests: permission(installation.permissions.pull_requests),
      },
    }
  }

  async listRepositories(userId?: string): Promise<GitHubRepository[]> {
    await this.ensureLoaded()
    if (this.oauthConfigured && !this.appConfigured) {
      const oauth = userId ? this.userTokens.get(userId) : undefined
      if (!oauth) return []
      return this.repositoriesForUserToken(oauth.accessToken)
    }
    if (!this.appConfigured) return []
    const installation = await this.findInstallation()
    if (!installation || installation.suspended_at) return []
    const token = await this.createInstallationToken(installation)
    return this.repositoriesForToken(token)
  }

  /** Refresh both permissions and credentials for each turn, including warm resumes. */
  async workspaceContext(userId?: string): Promise<RepositoryWorkspaceContext> {
    await this.ensureLoaded()
    let repositories: GitHubRepository[] = []
    let token = ""
    let scopeLabel = this.organization
    if (this.oauthConfigured && !this.appConfigured) {
      const oauth = userId ? this.userTokens.get(userId) : undefined
      if (oauth) {
        token = oauth.accessToken
        scopeLabel = oauth.login
        repositories = await this.repositoriesForUserToken(token)
      }
    } else if (this.appConfigured) {
      const installation = await this.findInstallation()
      if (installation && !installation.suspended_at) {
        if (!['read', 'write'].includes(installation.permissions.contents ?? '')) {
          throw new GitHubAccessError("The GitHub App needs repository Contents permission. Ask your organization administrator to approve code access.")
        }
        token = await this.createInstallationToken(installation)
        repositories = await this.repositoriesForToken(token)
      }
    }
    return {
      promptPrefix: repositories.length ? [
        "[Moyai organization repositories]",
        "The organization administrator has authorized all repositories listed in .moyai/repositories.json for this session.",
        "Read that catalog and choose the repositories relevant to the user's task; clone only what you need into repositories/<owner>/<name> using the catalog's HTTPS clone URLs.",
        "Git and GitHub CLI authentication are already available. Do not print credentials or place them in commands, remote URLs, or workspace files.",
        "[/Moyai organization repositories]",
      ].join("\n") : "",
      // Overwrite a restored catalog even after access is removed, without persisting credentials.
      workspaceFiles: { ".moyai/repositories.json": JSON.stringify({ organization: scopeLabel, repositories }, null, 2) + "\n" },
      env: { GH_TOKEN: token, GITHUB_TOKEN: token },
    }
  }

  private signOAuthState(userId: string): string {
    const payload = Buffer.from(
      JSON.stringify({ u: userId, n: randomBytes(12).toString("hex"), exp: this.now() + 10 * 60_000 }),
    ).toString("base64url")
    const sig = createHmac("sha256", this.config.sessionSecret).update(payload).digest("base64url")
    return `${payload}.${sig}`
  }

  private verifyOAuthState(state: string): string {
    const dot = state.indexOf(".")
    if (dot <= 0) throw new GitHubAccessError("Invalid GitHub OAuth state.", 400)
    const payload = state.slice(0, dot)
    const providedSig = state.slice(dot + 1)
    const expectedSig = createHmac("sha256", this.config.sessionSecret).update(payload).digest("base64url")
    const a = Buffer.from(providedSig)
    const b = Buffer.from(expectedSig)
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new GitHubAccessError("Invalid GitHub OAuth state signature.", 400)
    }
    const parsed = z.object({ u: z.string().min(1), exp: z.number() }).safeParse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    )
    if (!parsed.success || parsed.data.exp < this.now()) {
      throw new GitHubAccessError("GitHub OAuth state expired. Please try connecting again.", 400)
    }
    return parsed.data.u
  }

  private async repositoriesForUserToken(token: string): Promise<GitHubRepository[]> {
    const repositories = new Map<string, GitHubRepository>()
    for (let page = 1; page <= 5; page++) {
      const response = await this.request(
        `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`,
        token,
      )
      if (!response.ok) {
        throw new GitHubAccessError(`Authorized GitHub repositories could not be loaded (${response.status}). Try again shortly.`)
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

  private appJwt(): string {
    const now = Math.floor(this.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.config.githubAppId!.trim() })).toString("base64url")
    const unsigned = `${header}.${payload}`
    try {
      const key = createPrivateKey(this.config.githubAppPrivateKey!.replace(/\\n/g, "\n"))
      if (key.asymmetricKeyType !== "rsa") throw new Error("Expected RSA key")
      return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`
    } catch {
      throw new GitHubAccessError("GitHub App credentials are invalid. Ask your deployment administrator to check the App ID and private key.")
    }
  }

  private async request(path: string, token: string, method = "GET"): Promise<Response> {
    try {
      const response = await this.fetcher(`https://api.github.com${path}`, {
        method,
        redirect: "error",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2026-03-10",
          "user-agent": "Moyai",
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: "{}" } : {}),
        signal: AbortSignal.timeout(10_000),
      })
      return response
    } catch {
      throw new GitHubAccessError("GitHub could not be reached. Try again shortly.")
    }
  }

  private async findInstallation(): Promise<Installation | null> {
    const response = await this.request(`/orgs/${encodeURIComponent(this.organization!)}/installation`, this.appJwt())
    if (response.status === 404) return null
    if (!response.ok) throw new GitHubAccessError(`GitHub repository access could not be checked (${response.status}). Ask your organization administrator to check the app installation.`)
    const parsed = InstallationSchema.safeParse(await this.readJson(response))
    if (!parsed.success || parsed.data.account.login.toLowerCase() !== this.organization!.toLowerCase()
      || String(parsed.data.app_id) !== this.config.githubAppId!.trim()) {
      throw new GitHubAccessError("GitHub returned an installation outside the configured organization or app.")
    }
    return parsed.data
  }

  private async createInstallationToken(installation: Installation): Promise<string> {
    // Omitting repository_ids uses exactly the repositories the organization admin granted.
    const response = await this.request(`/app/installations/${installation.id}/access_tokens`, this.appJwt(), "POST")
    if (!response.ok) throw new GitHubAccessError(`GitHub repository credentials could not be issued (${response.status}). Ask your organization administrator to check the app installation.`)
    const parsed = z.object({ token: z.string().min(1), expires_at: z.string().datetime() }).safeParse(await this.readJson(response))
    if (!parsed.success || Date.parse(parsed.data.expires_at) <= this.now()) {
      throw new GitHubAccessError("GitHub returned invalid repository credentials. Try again shortly.")
    }
    return parsed.data.token
  }

  private async repositoriesForToken(token: string): Promise<GitHubRepository[]> {
    const repositories = new Map<string, GitHubRepository>()
    for (let page = 1; ; page++) {
      const response = await this.request(`/installation/repositories?per_page=100&page=${page}`, token)
      if (!response.ok) throw new GitHubAccessError(`Authorized GitHub repositories could not be loaded (${response.status}). Try again shortly.`)
      const parsed = RepositoryPageSchema.safeParse(await this.readJson(response))
      if (!parsed.success) throw new GitHubAccessError("GitHub returned an invalid repository list. Try again shortly.")
      for (const repository of parsed.data.repositories) {
        if (repository.owner.login.toLowerCase() !== this.organization!.toLowerCase()) {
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
      if (parsed.data.repositories.length < 100) break
      if (page >= 10_000) throw new GitHubAccessError("The GitHub repository list could not be loaded completely. Ask your deployment administrator to investigate.")
    }
    return [...repositories.values()].sort((a, b) => a.fullName.localeCompare(b.fullName))
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json()
    } catch {
      throw new GitHubAccessError("GitHub returned an unreadable response. Try again shortly.")
    }
  }
}

function permission(value: string | undefined): "none" | "read" | "write" {
  return value === "read" || value === "write" ? value : "none"
}
