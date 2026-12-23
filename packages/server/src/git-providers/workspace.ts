import type { RepositoryWorkspaceContext } from "../github.js"
import type { GitIdentity, GitProvider, GitRepository } from "./types.js"

const catalogPath = ".moyai/repositories.json"

export const emptyWorkspace = (): RepositoryWorkspaceContext => ({
  promptPrefix: "", workspaceFiles: { [catalogPath]: '{"organization":null,"repositories":[]}\n' }, env: {},
})

const instructions = (label: string, host: string, changeNoun: string, bot?: GitIdentity) => [
  `[${label} repositories]`,
  `${label} (${host}) repositories are listed in .moyai/repositories.json with a fullName that starts with "${host}/".`,
  "Clone only what you need from the catalog HTTPS URL into repositories/<parent>/<name>, using the last two parts of the fullName; Moyai supplies credentials.",
  `To open a ${changeNoun}, commit on a feature branch and call open_pull_request with repository set to that fullName. The github_* tools do not work on these repositories.`,
  ...(bot ? [`In these repositories, end commit messages with "Co-Authored-By: ${bot.name} <${bot.email}>" instead of any other co-author line.`] : []),
  `[/${label} repositories]`,
].join("\n")

/** Add the other providers' repositories to the GitHub workspace. Without any, GitHub's result or error is returned as is. */
export async function repositoryWorkspace(github: Promise<RepositoryWorkspaceContext>, providers: GitProvider[],
  userId: string): Promise<RepositoryWorkspaceContext> {
  const [base, ...catalogs] = await Promise.all([
    github.then(context => ({ context }), (error: unknown) => ({ error })),
    ...providers.map(async provider => ({
      provider, repositories: await provider.repositories.catalog(userId).then(catalog => catalog.repositories, (): GitRepository[] => []),
    })),
  ])
  const found = catalogs.filter(catalog => catalog.repositories.length)
  if (!found.length) {
    if ("error" in base) throw base.error
    return base.context
  }
  // Someone without GitHub access still gets a workspace for their other repositories.
  const context = "context" in base ? base.context : emptyWorkspace()
  const catalog = JSON.parse(context.workspaceFiles[catalogPath] ?? "{}") as { organization?: string | null; repositories?: unknown[] }
  const identified = (await Promise.all(found.map(async ({ provider }) => {
    const host = await provider.host()
    if (!host) return null
    const identity = (user?: string) => provider.credentials.commitIdentity?.(user).catch(() => undefined)
    const [author, bot] = await Promise.all([identity(userId), identity()])
    return { provider, host, author, bot }
  }))).filter((item): item is NonNullable<typeof item> => item !== null)
  const added = found.flatMap(item => item.repositories)
  return {
    ...context,
    promptPrefix: [context.promptPrefix, ...identified.map(item => instructions(item.provider.label, item.host, item.provider.changeNoun, item.bot))].filter(Boolean).join("\n\n"),
    repositories: [...(context.repositories ?? []), ...added.map(repository => repository.fullName)],
    gitIdentities: Object.fromEntries(identified.flatMap(({ host, author }) => author ? [[host, author]] : [])),
    workspaceFiles: {
      ...context.workspaceFiles,
      [catalogPath]: `${JSON.stringify({
        organization: catalog.organization ?? null, repositories: [...(catalog.repositories ?? []), ...added],
      }, null, 2)}\n`,
    },
  }
}
