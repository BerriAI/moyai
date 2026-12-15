import { createPrivateKey, sign } from "node:crypto"
import { z } from "zod"
import type { GitHubRepository, GitHubStatus } from "@moyai/shared"
import type { AppConfig } from "./config.js"
import { MemoryStore, type Store } from "./db/store.js"
import { GitHubManifest } from "./github-manifest.js"
import { GitHubOAuth } from "./github-oauth.js"
import { GitHubAccessError, GitHubCredentials, type InstallationClient } from "./github-settings.js"

export { GitHubAccessError } from "./github-settings.js"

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

const RepositoryPageSchema = z.object({ repositories: z.array(UserRepoSchema) })
const UserInstallations = z.object({ installations: z.array(z.object({ id: z.number().int().positive() })) })

export interface RepositoryWorkspaceContext {
  promptPrefix: string
  workspaceFiles: Record<string, string>
  env: Record<string, string>
  githubMcp: boolean
}

export class GitHubAccess {
  readonly credentials: GitHubCredentials
  readonly oauth: GitHubOAuth
  readonly manifest: GitHubManifest

  constructor(
    config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    store: Store = new MemoryStore(),
  ) {
    this.credentials = new GitHubCredentials(config, store)
    this.oauth = new GitHubOAuth(this.credentials, fetcher, now)
    this.manifest = new GitHubManifest(this.credentials, fetcher, now)
  }

  async configure(body: unknown, userId: string, test: boolean) {
    const draft = await this.credentials.draft(body)
    const { settings } = draft
    if (settings.mode === "app") {
      const response = await this.request("/app", this.appJwt(settings))
      if (!response.ok) throw new GitHubAccessError("Check the GitHub App ID and private key.", 400)
      const app = z.object({ id: z.number(), slug: z.string() }).safeParse(await this.readJson(response))
      if (!app.success || String(app.data.id) !== settings.appId || app.data.slug !== settings.appSlug) {
        throw new GitHubAccessError("The GitHub App ID and slug must match this private key.", 400)
      }
      const installation = await this.findInstallation(settings)
      if (installation?.suspended_at) throw new GitHubAccessError("The GitHub App installation is suspended.", 400)
      if (installation && !["read", "write"].includes(installation.permissions.contents ?? "")) {
        throw new GitHubAccessError("Grant the GitHub App repository Contents permission.", 400)
      }
      if (test) return { message: installation ? "GitHub verified the app and organization installation." : "App verified. Install it on the organization after saving." }
    }
    if (test && settings.mode === "oauth") return this.oauth.begin(userId, settings)
    if (test) throw new GitHubAccessError("Select an authentication mode to test.", 400)
    await this.credentials.save(draft)
    return { message: "GitHub settings saved." }
  }

  async status(userId?: string): Promise<GitHubStatus> {
    const { settings, revision } = await this.credentials.current()
    const base: GitHubStatus = {
      mode: settings.mode, configured: settings.mode !== "disabled", organization: null,
      installed: false, suspended: false, installUrl: null, manageUrl: null,
      repositorySelection: null, permissions: null,
    }
    if (settings.mode === "disabled") return base
    if (settings.mode === "oauth") {
      const token = await this.oauth.get(userId, settings, revision)
      return {
        ...base, organization: token?.login ?? null, installed: Boolean(token), installUrl: "/api/github/oauth/start",
        manageUrl: token ? "https://github.com/settings/applications" : null,
      }
    }
    base.organization = settings.organization
    base.installUrl = `https://github.com/apps/${encodeURIComponent(settings.appSlug)}/installations/new`
    const installation = await this.findInstallation(settings)
    if (!installation) return base
    return {
      ...base, installed: true, suspended: Boolean(installation.suspended_at),
      manageUrl: `https://github.com/organizations/${encodeURIComponent(installation.account.login)}/settings/installations/${installation.id}`,
      repositorySelection: installation.repository_selection,
      permissions: {
        contents: permission(installation.permissions.contents),
        pullRequests: permission(installation.permissions.pull_requests),
      },
    }
  }

  private async resolveAccess(userId?: string) {
    const { settings, revision } = await this.credentials.current()
    const empty = { repositories: [] as GitHubRepository[], token: "", organization: null as string | null, githubMcp: false }
    if (settings.mode === "disabled") return empty
    if (settings.mode === "oauth") {
      const grant = await this.oauth.get(userId, settings, revision)
      if (!grant || !userId) return empty
      const token = grant.accessToken
      const paths = settings.clientType === "github_app" ? await this.userInstallations(token, userId) : ["/user/repos"]
      const repositories = await this.repositoriesForToken(token, paths, undefined, userId)
      return { repositories, token, organization: grant.login, githubMcp: settings.githubMcp }
    }
    const { organization } = settings
    const installation = await this.findInstallation(settings)
    if (!installation || installation.suspended_at) return { ...empty, organization }
    if (!["read", "write"].includes(installation.permissions.contents ?? "")) {
      throw new GitHubAccessError("The GitHub App needs repository Contents permission. Ask your organization administrator to approve code access.")
    }
    const token = await this.createInstallationToken(settings, installation)
    const repositories = await this.repositoriesForToken(token, ["/installation/repositories"], organization)
    return { repositories, token, organization, githubMcp: false }
  }

  async catalog(userId: string) {
    const { organization, repositories } = await this.resolveAccess(userId)
    return { organization, repositories }
  }

  /** Refresh both permissions and credentials for each turn, including warm resumes. */
  async workspaceContext(userId?: string): Promise<RepositoryWorkspaceContext> {
    const { repositories, organization, token, githubMcp } = await this.resolveAccess(userId)
    return {
      githubMcp,
      promptPrefix: repositories.length ? [
        "[Moyai GitHub repositories]",
        "The repositories available to this session are listed in .moyai/repositories.json.",
        "Read that catalog and choose the repositories relevant to the user's task. Clone only what you need into repositories/<owner>/<name> using the catalog's HTTPS clone URLs.",
        "Git and GitHub CLI authentication are already available. Do not print credentials or place them in commands, remote URLs, or workspace files.",
        "[/Moyai GitHub repositories]",
      ].join("\n") : "",
      // Clear the catalog and credentials on a warm resume after disconnection.
      workspaceFiles: { ".moyai/repositories.json": JSON.stringify({ organization, repositories }, null, 2) + "\n" },
      env: { GH_TOKEN: token, GITHUB_TOKEN: token },
    }
  }

  private appJwt(client: InstallationClient): string {
    const now = Math.floor(this.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: client.appId })).toString("base64url")
    const unsigned = `${header}.${payload}`
    try {
      const key = createPrivateKey(client.privateKey.replace(/\\n/g, "\n"))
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

  private async findInstallation(client: InstallationClient): Promise<Installation | null> {
    const response = await this.request(`/orgs/${encodeURIComponent(client.organization)}/installation`, this.appJwt(client))
    if (response.status === 404) return null
    if (!response.ok) throw new GitHubAccessError(`GitHub repository access could not be checked (${response.status}). Ask your organization administrator to check the app installation.`)
    const parsed = InstallationSchema.safeParse(await this.readJson(response))
    if (!parsed.success || parsed.data.account.login.toLowerCase() !== client.organization.toLowerCase()
      || String(parsed.data.app_id) !== client.appId) {
      throw new GitHubAccessError("GitHub returned an installation outside the configured organization or app.")
    }
    return parsed.data
  }

  private async createInstallationToken(client: InstallationClient, installation: Installation): Promise<string> {
    // Omitting repository_ids uses exactly the repositories the organization admin granted.
    const response = await this.request(`/app/installations/${installation.id}/access_tokens`, this.appJwt(client), "POST")
    if (!response.ok) throw new GitHubAccessError(`GitHub repository credentials could not be issued (${response.status}). Ask your organization administrator to check the app installation.`)
    const parsed = z.object({ token: z.string().min(1), expires_at: z.string().datetime() }).safeParse(await this.readJson(response))
    if (!parsed.success || Date.parse(parsed.data.expires_at) <= this.now()) {
      throw new GitHubAccessError("GitHub returned invalid repository credentials. Try again shortly.")
    }
    return parsed.data.token
  }

  private async page(path: string, page: number, token: string, userId?: string) {
    const response = await this.request(`${path}?per_page=100&page=${page}`, token)
    if (userId && response.status === 401) {
      await this.oauth.disconnect(userId, token)
      throw new GitHubAccessError("GitHub authorization expired. Reconnect GitHub in Integrations.", 403)
    }
    if (!response.ok) throw new GitHubAccessError(`Authorized GitHub repositories could not be loaded (${response.status}). Try again shortly.`)
    return this.readJson(response)
  }

  private async userInstallations(token: string, userId: string) {
    const paths: string[] = []
    for (let page = 1; page <= 10_000; page++) {
      const result = UserInstallations.safeParse(await this.page("/user/installations", page, token, userId))
      if (!result.success) throw new GitHubAccessError("Could not load GitHub App installations.")
      for (const item of result.data.installations) paths.push(`/user/installations/${item.id}/repositories`)
      if (result.data.installations.length < 100) return paths
    }
    throw new GitHubAccessError("The GitHub installation list could not be loaded completely.")
  }

  private async repositoriesForToken(token: string, paths: string[], organization?: string, userId?: string): Promise<GitHubRepository[]> {
    const repositories = new Map<string, GitHubRepository>()
    for (const path of paths) {
      for (let page = 1; ; page++) {
        const body = await this.page(path, page, token, userId)
        const parsed = RepositoryPageSchema.safeParse(path === "/user/repos" ? { repositories: body } : body)
        if (!parsed.success) throw new GitHubAccessError("GitHub returned an invalid repository list. Try again shortly.")
        for (const repository of parsed.data.repositories) {
          if (organization && repository.owner.login.toLowerCase() !== organization.toLowerCase()) {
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
        if (page >= 10_000) throw new GitHubAccessError("The GitHub repository list could not be loaded completely.")
      }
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
