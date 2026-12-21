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

/** Pick the provider class for a repository, host or webhook, like LiteLLM's provider config lookup. */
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

  forHost(host: string): GitProvider | undefined {
    return this.all().find(provider => provider.handlesHost(host))
  }

  /** Resolve a repository key. A first segment containing a dot is a host; otherwise it is GitHub. */
  resolve(key: string): { provider: GitProvider; repo: RepoRef } | undefined {
    const slash = key.indexOf("/")
    const first = slash > 0 ? key.slice(0, slash) : ""
    if (first.includes(".")) {
      const provider = this.forHost(first)
      return provider && { provider, repo: provider.parseRepo(key.slice(slash + 1)) }
    }
    const github = this.get("github")
    return github && { provider: github, repo: github.parseRepo(key) }
  }
}
