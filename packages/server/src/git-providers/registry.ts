import { GitHubAccessError as GitAccessError } from "../github.js"
import type { GitProvider, GitProviderId, RepoRef } from "./types.js"

/**
 * One string per repository, used as the PR tracking and watch key and as the
 * `repository` argument agents pass. GitHub keeps bare "owner/name" so existing
 * rows, watches and tool calls are unchanged. Other providers are qualified by
 * host ("gitlab.example.com/group/sub/project"). GitHub logins cannot contain a
 * dot, so a leading host segment is never ambiguous.
 */
export function repoKey(repo: RepoRef): string {
  return repo.provider === "github" ? repo.path : `${repo.host}/${repo.path}`
}

/** Whether a path has between `min` and `max` plain segments, so it cannot escape the provider's repository namespace. */
export function validRepoPath(path: string, min: number, max: number): boolean {
  const parts = path.split("/")
  return parts.length >= min && parts.length <= max
    && parts.every(part => /^[\w.-]+$/.test(part) && part !== "." && part !== "..")
}

export interface RepoRoute { provider: GitProvider; repo: RepoRef }

/** Pick the provider class for a repository or webhook, like LiteLLM's provider config lookup. */
export class GitProviderRegistry {
  private readonly byId = new Map<GitProviderId, GitProvider>()

  constructor(providers: GitProvider[]) {
    for (const provider of providers) this.byId.set(provider.id, provider)
  }

  get(id: GitProviderId): GitProvider | undefined {
    return this.byId.get(id)
  }

  all(): GitProvider[] {
    return [...this.byId.values()]
  }

  /** Resolve a valid repository key. A first segment containing a dot is a host; otherwise it is GitHub. */
  resolve(key: string): RepoRoute | undefined {
    const slash = key.indexOf("/")
    const host = slash > 0 && key.slice(0, slash).includes(".") ? key.slice(0, slash).toLowerCase() : undefined
    const provider = host ? this.all().find(item => item.id !== "github" && item.host === host) : this.get("github")
    const repo = provider?.parseRepo(host ? key.slice(slash + 1) : key)
    return provider && repo && { provider, repo }
  }

  /** Like resolve, but an unknown host is an error the user can act on. */
  route(key: string): RepoRoute {
    const found = this.resolve(key)
    if (found) return found
    const github = this.get("github")
    // GitHubAccess reports malformed owner/name values itself.
    if (github && !key.split("/")[0]!.includes(".")) return { provider: github, repo: { provider: "github", host: github.host, path: key } }
    throw new GitAccessError("This repository is not on a Git host connected to Moyai.", 404, "repo_not_found")
  }
}
