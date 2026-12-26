import { timingSafeEqual } from "node:crypto"
import { lstat, mkdir, rm, writeFile } from "node:fs/promises"
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

/** Sent by the desktop app with every request. Other programs on the computer can reach the runner's port too. */
export const RUNNER_ACCESS_KEY_HEADER = "x-moyai-runner-key"

/** Marks a folder the runner created for itself, so it never empties one that was already in use. */
export const WORKSPACE_MARKER = ".moyai-runner-workspace"

function contains(parent: string, path: string): boolean {
  const local = relative(parent, path)
  return !isAbsolute(local) && local.split(sep)[0] !== ".."
}

/**
 * On someone's own computer the agent works in a folder that belongs to them. The runner empties its
 * workspace whenever a session binds, so that must be a separate folder of its own. Everything that
 * deletes, restores or uploads takes the workspace, never the project. Later checks pass the real folder the runner
 * started in.
 */
export function resolveProject(projectDir: string, workspaceDir: string | undefined, startedIn?: string): string {
  if (!workspaceDir) throw new Error("Set MOYAI_WORKSPACE_DIR to a folder for the runner's own files.")
  if (!isAbsolute(projectDir) || !isAbsolute(workspaceDir)) throw new Error("The project and workspace folders must be absolute paths.")
  const project = realpathSync(projectDir)
  if (!statSync(project).isDirectory()) throw new Error("The project folder is not a folder.")
  // The agent can replace this folder, or one above it, with a link. Emptying it would then empty whatever the link points to.
  if (lstatSync(workspaceDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("The runner's workspace must be a real folder, not a link.")
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 })
  const workspace = realpathSync(workspaceDir)
  if (startedIn && workspace !== startedIn) throw new Error("The runner's workspace is no longer the folder it started in.")
  if (contains(workspace, project)) {
    throw new Error("The project folder cannot be the runner's workspace or inside it. The workspace is emptied between sessions.")
  }
  const marker = join(workspaceDir, WORKSPACE_MARKER)
  if (!existsSync(marker)) {
    if (readdirSync(workspaceDir).length > 0) throw new Error("The runner's workspace must be an empty folder. It is emptied between sessions.")
    writeFileSync(marker, "Moyai empties this folder between sessions.\n", { flag: "wx", mode: 0o600 })
  }
  return project
}

/**
 * Writes one of Moyai's own files. The agent can write to the workspace, so a link it left there must not send
 * this into the project: anything on the way that is not a real folder is replaced.
 */
export async function replaceWorkspaceFile(workspace: string, path: string, content: string): Promise<void> {
  const parts = relative(workspace, resolve(workspace, path)).split(sep)
  let current = workspace
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    const info = await lstat(current).catch(() => undefined)
    if (info?.isDirectory()) continue
    if (info) await rm(current)
    await mkdir(current)
  }
  const target = join(current, parts.at(-1)!)
  await rm(target, { recursive: true, force: true })
  await writeFile(target, content, { encoding: "utf8", flag: "wx" })
}

/** Where a path the agent wants to share lives. Relative paths start in the project, its working directory. */
export function shareLocation(workspace: string, path: string, project?: string): { root: string; path: string } {
  if (!project) return { root: workspace, path }
  const absolute = resolve(project, path)
  // A home folder contains the workspace, so check the workspace first.
  return contains(workspace, absolute) || !contains(project, absolute)
    ? { root: workspace, path: isAbsolute(path) ? path : absolute }
    : { root: project, path: isAbsolute(path) ? path : absolute }
}

export function projectInstructions(project: string, workspace: string): string {
  return [
    `You are running on the person's own computer, not in a sandbox. Your working directory is ${project}. Its files are their real files, and changes take effect immediately.`,
    "Use their existing checkouts, tools and Git credentials in place. Clone a repository only when it is not already on the computer.",
    `Moyai's own files for this session are in ${workspace}. Resolve Moyai workspace-relative paths such as .moyai/handoff-context.md against that folder.`,
  ].join("\n")
}

/**
 * On a person's computer, Claude Code also reads their own settings, whose `env` outranks the environment it was
 * started with. Someone who points Claude Code at another provider would send Moyai's turns there. Session settings
 * outrank theirs, so repeat the route here. Everything else they configured still applies.
 */
export function claudeRoute(env: NodeJS.ProcessEnv) {
  const settings = Object.fromEntries([
    "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL",
    // Unset for Moyai, so blank out whatever they have.
    "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  ].map(name => [name, env[name] ?? ""]))
  return { claudeCode: { options: { settings: { env: settings } } } }
}

export function validAccessKey(expected: string, supplied: unknown): boolean {
  if (typeof supplied !== "string") return false
  const a = Buffer.from(expected), b = Buffer.from(supplied)
  return a.length === b.length && timingSafeEqual(a, b)
}
