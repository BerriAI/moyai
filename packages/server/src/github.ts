import { createPrivateKey, sign } from "node:crypto"
import { z } from "zod"
import type { GitHubRepository, GitHubStatus } from "@moyai/shared"
import type { AppConfig } from "./config.js"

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

/** Only the configured organization may authorize repositories for this deployment. */
export class GitHubAccess {
  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get configured(): boolean {
    return Boolean(this.config.githubOrganization?.trim() && this.config.githubAppId?.trim()
      && this.config.githubAppSlug?.trim() && this.config.githubAppPrivateKey?.trim())
  }

  get organization(): string | null {
    return this.config.githubOrganization?.trim() || null
  }

  async status(): Promise<GitHubStatus> {
    const base: GitHubStatus = {
      configured: this.configured,
      organization: this.organization,
      installed: false,
      suspended: false,
      installUrl: this.configured ? `https://github.com/apps/${encodeURIComponent(this.config.githubAppSlug!.trim())}/installations/new` : null,
      manageUrl: null,
      repositorySelection: null,
      permissions: null,
    }
    if (!this.configured) return base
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

  async listRepositories(): Promise<GitHubRepository[]> {
    if (!this.configured) return []
    const installation = await this.findInstallation()
    if (!installation || installation.suspended_at) return []
    const token = await this.createInstallationToken(installation)
    return this.repositoriesForToken(token)
  }

  /** Refresh both permissions and credentials for each turn, including warm resumes. */
  async workspaceContext(): Promise<RepositoryWorkspaceContext> {
    let repositories: GitHubRepository[] = []
    let token = ""
    if (this.configured) {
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
      workspaceFiles: { ".moyai/repositories.json": JSON.stringify({ organization: this.organization, repositories }, null, 2) + "\n" },
      env: { GH_TOKEN: token, GITHUB_TOKEN: token },
    }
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
