import { createPrivateKey, randomBytes, sign } from "node:crypto"
import { z } from "zod"
import type { GitHubRepository, GitHubStatus, OpenSessionPullRequest } from "@moyai/shared"
import type { AppConfig } from "./config.js"
import { MemoryStore, type Store } from "./db/store.js"
import { GitHubAccessError, GitHubConnections, type AppKey, type Install } from "./github-connections.js"
import type { AuthUser } from "./auth/auth.js"
import { withSpan } from "./telemetry.js"

export { GitHubAccessError } from "./github-connections.js"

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
const scopedCredentialsKey = "MOYAI_GITHUB_REPO_TOKENS"
const gitIdentityKey = "MOYAI_GIT_COMMITTER"

type GitIdentity = { name: string; email: string }
const GitHubAccountSchema = z.object({ id: z.number().int().positive(), login: z.string().min(1) })
const BotAccountSchema = GitHubAccountSchema.extend({ type: z.string() })

function noreplyIdentity(account: z.infer<typeof GitHubAccountSchema>): GitIdentity {
  return { name: account.login, email: `${account.id}+${account.login}@users.noreply.github.com` }
}

const UserInstallationsSchema = z.object({
  installations: z.array(z.object({
    id: z.number().int().positive(),
    account: z.object({ login: z.string(), type: z.string() }),
    suspended_at: z.string().nullable().optional(),
  })),
})

export interface RepositoryWorkspaceContext {
  promptPrefix: string
  workspaceFiles: Record<string, string>
  env: Record<string, string>
  scopedSecrets?: string[]
}

export class GitHubAccess {
  readonly connections: GitHubConnections

  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    store: Store = new MemoryStore(),
  ) {
    this.connections = new GitHubConnections(config, store, fetcher, now)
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
        const response = await this.request(`/user/installations?per_page=100&page=${page}`, token)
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

  private async sessionPullRequestAccess(userId: string, repository: string, write: boolean) {
    const settings = await this.connections.settings()
    const link = await this.connections.token(userId, this.connections.client(settings))
    const app = this.connections.app(settings)
    if (!link && !app) throw new GitHubAccessError("Connect your GitHub account or ask an administrator to configure the GitHub App.", 403)
    const [owner, name] = repository.split("/")
    const repoPath = `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}`
    if (!this.matchesOrganization(owner!)) {
      throw new GitHubAccessError("This repository is outside the configured GitHub organization.", 403)
    }
    const installationToken = async () => {
      const installed = await this.request(`${repoPath}/installation`, this.appJwt(app!))
      if (!installed.ok) throw pullRequestError(installed.status)
      const installation = InstallationSchema.safeParse(await this.readJson(installed))
      if (!installation.success || installation.data.suspended_at ||
          String(installation.data.app_id) !== app!.id ||
          installation.data.account.login.toLowerCase() !== owner!.toLowerCase() ||
          (!this.connections.legacyApp && !settings?.installations.some(item => item.id === installation.data.id))) {
        throw pullRequestError(404)
      }
      if (write && (permission(installation.data.permissions.contents) !== "write" ||
          permission(installation.data.permissions.pull_requests) !== "write")) {
        throw new GitHubAccessError("The GitHub App needs Contents and Pull requests write access for this repository.", 403)
      }
      if (!write && permission(installation.data.permissions.pull_requests) === "none") throw pullRequestError(403)
      return this.createInstallationToken(app!, installation.data.id, {
        repositories: [name!], permissions: write ? { contents: "write", pull_requests: "write" } : { pull_requests: "read" },
      })
    }
    const token = link?.token ?? await installationToken()
    const prUrl = (number: number) => ({ url: `https://github.com/${owner}/${name}/pull/${number}` })
    return { link, repoPath, token, prUrl, owner: owner! }
  }

  private async openPullRequestsForHead(repoPath: string, token: string, owner: string, branch: string, base?: string) {
    const query = new URLSearchParams({ state: "open", head: `${owner}:${branch}`, per_page: "1" })
    if (base !== undefined) query.set("base", base)
    const response = await this.request(`${repoPath}/pulls?${query}`, token)
    if (!response.ok) throw pullRequestError(response.status)
    return this.readJson(response)
  }

  async sessionPullRequest(userId: string, repository: string, branch: string) {
    const { repoPath, token, prUrl, owner } = await this.sessionPullRequestAccess(userId, repository, false)
    const parsed = z.object({
      number: z.number().int().positive(),
      base: z.object({ ref: z.string() }),
      head: z.object({ sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
    }).array().safeParse(await this.openPullRequestsForHead(repoPath, token, owner, branch))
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
    const { repoPath, token } = await this.sessionPullRequestAccess(userId, repository, false)
    const response = await this.request(`${repoPath}/pulls/${prNumber}`, token)
    if (!response.ok) throw pullRequestError(response.status)
    const parsed = z.object({
      number: z.number().int().positive(),
      state: z.enum(["open", "closed"]),
      mergeable: z.boolean().nullable(),
      mergeable_state: z.string().default("unknown"),
      head: z.object({ sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
    }).safeParse(await this.readJson(response))
    if (!parsed.success || parsed.data.number !== prNumber) {
      throw new GitHubAccessError("GitHub returned invalid pull request details.")
    }
    return {
      state: parsed.data.state,
      mergeable: parsed.data.mergeable,
      mergeableState: parsed.data.mergeable_state,
      headSha: parsed.data.head.sha,
    }
  }

  async commentOnSessionPullRequest(userId: string, repository: string, prNumber: number, body: string): Promise<void> {
    const { repoPath, token } = await this.sessionPullRequestAccess(userId, repository, true)
    const response = await this.request(`${repoPath}/issues/${prNumber}/comments`, token, "POST", JSON.stringify({ body }))
    if (!response.ok) throw pullRequestError(response.status)
  }

  async openSessionPullRequest(userId: string, input: OpenSessionPullRequest, push: (token: string) => Promise<void>) {
    const { link, repoPath, token, prUrl } = await this.sessionPullRequestAccess(userId, input.repository, true)
    const response = await this.request(repoPath, token)
    if (!response.ok) throw pullRequestError(response.status)
    const parsedRepo = UserRepoSchema.extend({ permissions: z.object({ push: z.boolean() }).optional() })
      .safeParse(await this.readJson(response))
    if (!parsedRepo.success) throw new GitHubAccessError("GitHub returned invalid repository details.")
    const repo = parsedRepo.data
    if (`${repo.owner.login}/${repo.name}`.toLowerCase() !== input.repository.toLowerCase()) throw pullRequestError(404)
    if ((link && repo.permissions?.push !== true) || repo.archived) {
      throw new GitHubAccessError("Your GitHub identity needs write access to a repository that is not archived.", 403)
    }
    const base = input.baseBranch ?? repo.default_branch
    if (input.branch === base || input.branch === repo.default_branch) {
      throw new GitHubAccessError("Create a feature branch and commit your changes before opening a pull request.", 422)
    }
    const pullRequestNumber = z.object({ number: z.number().int().positive() })
    const findOpenPullRequest = async (base?: string) => {
      const existing = pullRequestNumber.array().safeParse(await this.openPullRequestsForHead(repoPath, token, repo.owner.login, input.branch, base))
      if (!existing.success) throw new GitHubAccessError("GitHub returned invalid pull request details.")
      return existing.data[0]?.number
    }
    if (input.updateExisting) {
      const existing = await findOpenPullRequest()
      if (existing !== undefined) {
        await push(token)
        return prUrl(existing)
      }
    }
    if (input.baseBranch !== undefined) {
      const missingBase = () => new GitHubAccessError("The base branch does not exist in this GitHub repository.", 422)
      if (base === "." || base === "..") throw missingBase()
      const branch = await this.request(`${repoPath}/branches/${encodeURIComponent(base)}`, token)
      if (branch.status === 404) throw missingBase()
      if (!branch.ok) throw pullRequestError(branch.status)
      const parsedBranch = z.object({ name: z.string() }).safeParse(await this.readJson(branch))
      if (!parsedBranch.success) throw new GitHubAccessError("GitHub returned invalid branch details.")
      if (parsedBranch.data.name !== base) throw missingBase()
    }
    await push(token)
    const created = await this.request(`${repoPath}/pulls`, token, "POST", JSON.stringify({
      title: input.title, body: input.body, head: input.branch, base, draft: input.draft ?? false,
    }))
    if (created.status === 422) {
      const validation = await created.text().catch(() => "")
      if (/pull request already exists/i.test(validation)) {
        const existing = await findOpenPullRequest(base)
        if (existing !== undefined) return prUrl(existing)
      }
      throw pullRequestError(422, validation)
    }
    if (!created.ok) throw pullRequestError(created.status)
    const result = pullRequestNumber.safeParse(await this.readJson(created))
    if (!result.success) throw new GitHubAccessError("GitHub returned an invalid pull request response.")
    return prUrl(result.data.number)
  }

  private async repositoryAccess(userId?: string, requireContents = false) {
    const settings = await this.connections.settings()
    const link = await this.connections.token(userId, this.connections.client(settings))
    const app = this.connections.app(settings)
    if (link) {
      if (!settings || !app || this.connections.legacyClient) {
        return { token: link.token, scopeLabel: link.login, repositories: await this.repositoriesForUserToken(link.token),
          identity: requireContents ? await this.linkedGitIdentity(link.token) : undefined }
      }
      const accessible = new Set((await this.userInstallations(link.token)).map(item => item.id))
      const repositories = await Promise.all(settings.installations.filter(item => accessible.has(item.id)).map(async item => {
        const installation = await this.refreshInstallation(app, item)
        if (!installation || installation.suspended_at || !hasContentsAccess(installation)) return []
        return this.repositoriesForToken(link.token, `/user/installations/${installation.id}/repositories`, installation.account.login)
      }))
      const accessibleRepositories = repositories.flat()
      const token = accessibleRepositories.length ? link.token : ""
      return { token, scopeLabel: link.login, repositories: accessibleRepositories,
        identity: token && requireContents ? await this.linkedGitIdentity(token) : undefined }
    }
    if (app && this.appConfigured) {
      const speculativeBot = requireContents ? this.botGitIdentity(app) : undefined
      const installation = await this.findInstallation()
      if (installation && !installation.suspended_at) {
        if (requireContents && !hasContentsAccess(installation)) {
          throw new GitHubAccessError("The GitHub App needs repository Contents permission. Ask your organization administrator to approve code access.")
        }
        const token = await this.createInstallationToken(app, installation.id)
        const repositories = await this.repositoriesForToken(token, "/installation/repositories", this.organization!)
        const identity = requireContents
          ? ((await speculativeBot) ?? await this.botGitIdentity(app, token))
          : undefined
        return { token, scopeLabel: this.organization, repositories, identity }
      }
      return { token: "", scopeLabel: this.organization, repositories: [] }
    }
    if (!settings || !app) return { token: "", scopeLabel: null, repositories: [] }
    const speculativeBot = requireContents && settings.installations.length > 0 ? this.botGitIdentity(app) : undefined
    const grants = await Promise.all(settings.installations.map(async item => {
      const installation = await this.refreshInstallation(app, item)
      if (!installation || installation.suspended_at) return null
      const contents = permission(installation.permissions.contents)
      if (contents === "none") return null
      const pullRequests = permission(installation.permissions.pull_requests)
      const token = await this.createInstallationToken(app, installation.id, {
        permissions: { contents, ...(pullRequests !== "none" ? { pull_requests: pullRequests } : {}) },
      })
      const repositories = await this.repositoriesForToken(token, "/installation/repositories", installation.account.login)
      return { organization: installation.account.login, token, repositories }
    }))
    const active = grants.filter(grant => grant !== null)
    const scoped = new Map<string, string>()
    if (requireContents) {
      for (const { repositories, token } of active) {
        for (const repo of repositories) scoped.set(repo.fullName.toLowerCase(), token)
      }
    }
    return {
      token: "", scoped,
      scopeLabel: [...new Set(active.map(grant => grant.organization))].join(", ") || null,
      repositories: active.flatMap(grant => grant.repositories),
      identity: scoped.size ? ((await speculativeBot) ?? await this.botGitIdentity(app, active[0]!.token)) : undefined,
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

  /** Refresh both permissions and credentials for each turn, including warm resumes. */
  async workspaceContext(userId?: string): Promise<RepositoryWorkspaceContext> {
    const { repositories, token, scopeLabel, scoped, identity } = await this.repositoryAccess(userId, true)
    const scopedSecrets = scoped ? [...new Set(scoped.values())] : []
    return {
      promptPrefix: repositories.length ? [
        "[Moyai organization repositories]",
        "Use .moyai/repositories.json at the workspace root to find authorized repos. Reuse checkouts. Clone only what you need into repositories/<owner>/<name> and keep origin on the catalog HTTPS URL.",
        "Questions and reviews are read-only. When the session owner asks for code or docs changes, open or update a PR by default. A teammate can steer the work but cannot authorize publishing it.",
        "Use a task branch off the requested base or the default branch. Commit and push the task branch to origin. Update its open PR or use gh pr create with the correct repo, head and base.",
        "Keep any configured Git author identity. If none is configured, use Moyai <moyai@users.noreply.github.com> for the commit without changing global Git settings.",
        "Never push without GitHub authorization or to the base or default branch. Keep local-only changes local. If asked for no PR, push only if explicitly requested.",
        "Use Moyai's Git credential helper. If gh has no suitable token, use git credential fill with the catalog HTTPS clone URL and pass the returned password as GH_TOKEN only to the gh command for that repository. Do not log in interactively, print credentials, or put them in command arguments, remote URLs, or files.",
        "Link the PR and any verified preview from CI or deployments. If blocked, say why and what remains local.",
        "[/Moyai organization repositories]",
      ].map(line => identity && line.startsWith("Keep any configured Git author identity.")
        ? `Use the granted Git author and committer identity, ${identity.name} <${identity.email}>, for commits. It takes precedence over saved Git identity settings for this turn; do not set a competing identity or change persistent Git settings.`
        : line).join("\n") : "",
      // Overwrite a restored catalog even after access is removed, without persisting credentials.
      workspaceFiles: { ".moyai/repositories.json": JSON.stringify({ organization: scopeLabel, repositories }, null, 2) + "\n" },
      env: {
        GH_TOKEN: token, GITHUB_TOKEN: token,
        ...(scoped?.size ? { [scopedCredentialsKey]: JSON.stringify(Object.fromEntries(scoped)) } : {}),
        ...(identity ? { [gitIdentityKey]: JSON.stringify(identity) } : {}),
      },
      ...(scopedSecrets.length ? { scopedSecrets } : {}),
    }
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

  private async request(path: string, token?: string, method = "GET", body = "{}", authScheme = "Bearer"): Promise<Response> {
    try {
      const response = await this.fetcher(`https://api.github.com${path}`, {
        method,
        redirect: "error",
        headers: {
          accept: "application/vnd.github+json",
          ...(token !== undefined ? { authorization: `${authScheme} ${token}` } : {}),
          "x-github-api-version": "2026-03-10",
          "user-agent": "Moyai",
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body } : {}),
        signal: AbortSignal.timeout(10_000),
      })
      return response
    } catch {
      throw new GitHubAccessError("GitHub could not be reached. Try again shortly.")
    }
  }

  private async findInstallation(): Promise<Installation | null> {
    return withSpan("moyai.github.find_installation", { "moyai.github.organization": this.organization ?? "" }, async () => {
      const response = await this.request(`/orgs/${encodeURIComponent(this.organization!)}/installation`, this.appJwt(this.connections.legacyApp!))
      if (response.status === 404) return null
      if (!response.ok) throw new GitHubAccessError(`GitHub repository access could not be checked (${response.status}). Ask your organization administrator to check the app installation.`)
      const parsed = InstallationSchema.safeParse(await this.readJson(response))
      if (!parsed.success || parsed.data.account.login.toLowerCase() !== this.organization!.toLowerCase()
        || String(parsed.data.app_id) !== this.config.githubAppId!.trim()) {
        throw new GitHubAccessError("GitHub returned an installation outside the configured organization or app.")
      }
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
      if (!parsed?.success) throw new GitHubAccessError("GitHub App installations could not be loaded. Try again shortly.")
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
      const response = await this.request(`/app/installations/${id}`, this.appJwt(app))
      if (response.status === 404) return null
      if (!response.ok) throw new GitHubAccessError("GitHub repository access could not be checked. Try again shortly.")
      const parsed = InstallationSchema.safeParse(await this.readJson(response))
      if (!parsed.success || parsed.data.id !== id || String(parsed.data.app_id) !== app.id ||
        !this.matchesOrganization(parsed.data.account.login)) return null
      return parsed.data
    })
  }

  private async createInstallationToken(app: AppKey, installationId: number, scope?: {
    repository_ids?: number[]; repositories?: string[]; permissions: Record<string, string>
  }): Promise<string> {
    return withSpan("moyai.github.create_installation_token", { "moyai.github.installation_id": installationId }, async () => {
      const response = await this.request(`/app/installations/${installationId}/access_tokens`, this.appJwt(app), "POST", JSON.stringify(scope))
      if (!response.ok) throw new GitHubAccessError(`GitHub repository credentials could not be issued (${response.status}). Ask your organization administrator to check the app installation.`)
      const parsed = z.object({ token: z.string().min(1), expires_at: z.string().datetime() }).safeParse(await this.readJson(response))
      if (!parsed.success || Date.parse(parsed.data.expires_at) <= this.now()) {
        throw new GitHubAccessError("GitHub returned invalid repository credentials. Try again shortly.")
      }
      return parsed.data.token
    })
  }

  private async repositoriesForToken(token: string, path: string, organization: string): Promise<GitHubRepository[]> {
    return withSpan("moyai.github.repositories", { "moyai.github.organization": organization }, async (span) => {
      const repositories = new Map<string, GitHubRepository>()
      for (let page = 1; ; page++) {
        const response = await this.request(`${path}?per_page=100&page=${page}`, token)
        if (!response.ok) throw new GitHubAccessError(`Authorized GitHub repositories could not be loaded (${response.status}). Try again shortly.`)
        const parsed = RepositoryPageSchema.safeParse(await this.readJson(response))
        if (!parsed.success) throw new GitHubAccessError("GitHub returned an invalid repository list. Try again shortly.")
        for (const repository of parsed.data.repositories) {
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
        if (parsed.data.repositories.length < 100) break
        if (page >= 10_000) throw new GitHubAccessError("The GitHub repository list could not be loaded completely. Ask your deployment administrator to investigate.")
      }
      span.setAttribute("moyai.github.repository_count", repositories.size)
      return [...repositories.values()].sort((a, b) => a.fullName.localeCompare(b.fullName))
    })
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json()
    } catch {
      throw new GitHubAccessError("GitHub returned an unreadable response. Try again shortly.")
    }
  }
}

function pullRequestError(status: number, validation = "") {
  switch (status) {
    case 401: return new GitHubAccessError("GitHub authorization expired or was revoked. Reconnect your GitHub account in Settings.", 403)
    case 403: return new GitHubAccessError("GitHub denied access. Check your repository write access and the GitHub App permissions.", 403)
    case 404: return new GitHubAccessError("GitHub could not find this repository. Check your access and that the GitHub App is installed on it.", 404)
    case 422: {
      const message = /no commits between/i.test(validation) ? "There are no commits to open a pull request with. Commit changes on your branch first."
        : /pull request already exists/i.test(validation) ? "A pull request is already open for this branch on GitHub."
        : "GitHub could not open the pull request. Check the branch, its commits, and the pull request title."
      return new GitHubAccessError(message, 422)
    }
    default: return new GitHubAccessError("GitHub could not complete the pull request request. Try again shortly.")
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
