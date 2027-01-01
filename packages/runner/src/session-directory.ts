import { lstat, readdir } from "node:fs/promises"
import { isAbsolute, join, resolve, sep } from "node:path"

// The directory a turn runs in: the sole checkout under repositories/, otherwise the workspace root.
export async function repositoryCwd(workspace: string): Promise<string> {
  const repositories = join(workspace, "repositories")
  try {
    if (!(await lstat(repositories)).isDirectory()) return workspace
    let checkout: string | undefined
    for (const owner of await readdir(repositories, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue
      const directory = join(repositories, owner.name)
      for (const repo of await readdir(directory, { withFileTypes: true })) {
        if (!repo.isDirectory()) continue
        const path = join(directory, repo.name)
        const git = await lstat(join(path, ".git")).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
        if (!git?.isDirectory() && !git?.isFile()) continue
        if (checkout) return workspace
        checkout = path
      }
    }
    return checkout ?? workspace
  } catch {
    return workspace
  }
}

// Some harnesses tie a conversation to the directory it started in and refuse to resume it anywhere
// else, naming that directory in the error. Only a directory inside the workspace is accepted.
export function refusedSessionDirectory(error: unknown, workspaceRoot: string, cwd: string): string | undefined {
  if (!error || typeof error !== "object" || (error as { code?: unknown }).code !== -32602) return undefined
  const data = (error as { data?: unknown }).data
  const directory = data && typeof data === "object" ? (data as { directory?: unknown }).directory : undefined
  if (typeof directory !== "string" || !isAbsolute(directory)) return undefined
  const path = resolve(directory)
  const root = resolve(workspaceRoot)
  const inside = path === root || path.startsWith(root + sep)
  return inside && path !== resolve(cwd) ? path : undefined
}
