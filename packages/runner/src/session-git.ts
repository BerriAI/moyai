import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { copyFile, lstat, mkdtemp, open, opendir, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { GitHubRepoName, SESSION_GIT_PATCH_LIMITS, SESSION_GIT_TIMEOUTS, SESSION_WORKSPACE_LIMITS, type LocalHandoffInput, type RunnerGitPush, type RunnerGitPushConflictReason, type SessionGitChange, type SessionGitChanges, type SessionGitRepository, type SessionGitStatus } from "@moyai/shared"
import { z } from "zod"
import { withGitHubCredentials } from "./github-credentials.js"

const exec = promisify(execFile)
const gitEnv = {
  PATH: process.env.PATH,
  LANG: "C",
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = gitEnv, timeout = SESSION_GIT_TIMEOUTS.commandMs, signal?: AbortSignal) {
  const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args], {
    cwd, env, timeout, signal, maxBuffer: 2 * 1024 * 1024,
  })
  return stdout
}

function githubRepo(remote: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i.exec(remote.trim())
  const parsed = GitHubRepoName.safeParse(match?.[1]?.replace(/\.git$/i, ""))
  if (parsed.success) return parsed.data
}

export function parseGitStatus(output: string) {
  let branch: string | null = null
  let upstream: string | null = null
  let ahead: number | null = null
  let dirty = false
  for (const entry of output.split("\0")) {
    if (entry.startsWith("# branch.head ")) {
      const head = entry.slice(14)
      branch = head === "(detached)" ? null : head
    } else if (entry.startsWith("# branch.upstream ")) {
      upstream = entry.slice(18)
    } else if (entry.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -\d+$/.exec(entry)
      if (match) ahead = Number(match[1])
    } else if (entry && !entry.startsWith("# ")) {
      dirty = true
    }
  }
  return { branch, upstream, ahead, dirty }
}

async function directories(path: string) {
  const dir = await opendir(path).catch(() => null)
  if (!dir) return { paths: [], truncated: true }
  const paths: string[] = []
  let seen = 0
  for await (const entry of dir) {
    if (++seen > 256) break
    if (entry.isDirectory() && !entry.name.startsWith(".")) paths.push(join(path, entry.name))
  }
  return { paths: paths.sort((a, b) => a.localeCompare(b)), truncated: seen > 256 }
}

const CatalogRepository = z.object({ fullName: GitHubRepoName, defaultBranch: z.string().min(1).max(255) })

/** The catalog is agent-writable, so its default branches only advise the UI; the server re-checks before opening a pull request. */
async function catalogDefaultBranches(root: string): Promise<Map<string, string>> {
  const branches = new Map<string, string>()
  try {
    const file = join(root, ".moyai", "repositories.json")
    const stats = await lstat(file)
    if (!stats.isFile() || stats.size > 8 * 1024 * 1024) return branches
    const catalog = z.object({ repositories: z.unknown().array() }).safeParse(JSON.parse(await readFile(file, "utf8")))
    if (!catalog.success) return branches
    for (const entry of catalog.data.repositories) {
      const parsed = CatalogRepository.safeParse(entry)
      if (parsed.success) branches.set(parsed.data.fullName.toLowerCase(), parsed.data.defaultBranch)
    }
  } catch {
    return branches
  }
  return branches
}

async function repositoryIdentity(cwd: string, signal: AbortSignal) {
  const dotGit = await lstat(join(cwd, ".git")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
    return null
  })
  if (!dotGit || (!dotGit.isDirectory() && !dotGit.isFile())) return
  return githubRepo(await git(cwd, ["config", "--local", "--get", "remote.origin.url"], gitEnv, undefined, signal)
    .catch((error: { code?: unknown }) => {
      if (error.code !== 1) throw error
      return ""
    }))
}

async function inspectRepo(
  path: string, cwd: string, signal: AbortSignal, defaultBranches: Map<string, string>,
): Promise<SessionGitRepository | null> {
  if (signal.aborted) return null
  const readGit = (args: string[]) => git(cwd, args, gitEnv, undefined, signal)
  const repository = await repositoryIdentity(cwd, signal).catch(() => undefined)
  if (!repository) return null
  const [output, commit] = await Promise.all([
    readGit(["status", "--porcelain=v2", "--branch", "-z", "--ignore-submodules=dirty"]),
    readGit(["log", "-1", "--format=%H%x00%s%x00%b"]).catch(() => ""),
  ])
  const [id, subject = "", body = ""] = commit.split("\0")
  const status = parseGitStatus(output)
  if (!status.upstream && id && status.branch) {
    const base = (await readGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")).trim()
    if (base) {
      const count = (await readGit(["rev-list", "--count", `refs/remotes/${base}..${id}`]).catch(() => "")).trim()
      if (/^\d+$/.test(count)) {
        status.upstream = base
        status.ahead = Number(count)
      }
    }
  }
  const defaultBranch = defaultBranches.get(repository.toLowerCase())
  return {
    path, repository, ...status,
    ...(defaultBranch === undefined ? {} : { defaultBranch }),
    lastCommit: id ? { id, subject: subject.slice(0, 256), body: body.trim().slice(0, 8_000) } : null,
  }
}

export function invalidRelativePath(path: string) {
  return isAbsolute(path) || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..")
}

export async function withCheckout<T>(root: string, path: string, use: (cwd: string) => Promise<T>): Promise<T | undefined> {
  const actualRoot = await realpath(root).catch(() => undefined)
  if (!actualRoot) return
  const prefix = actualRoot.endsWith(sep) ? actualRoot : actualRoot + sep
  let cwd = actualRoot
  if (path !== ".") {
    if (invalidRelativePath(path)) return
    const candidate = resolve(actualRoot, path)
    if (!candidate.startsWith(prefix)) return
    const actualCwd = await realpath(candidate).catch(() => undefined)
    if (!actualCwd || !actualCwd.startsWith(prefix) || actualCwd !== candidate) return
    cwd = actualCwd
  }
  if (process.platform !== "linux") return use(cwd)
  const directory = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => undefined)
  if (!directory) return
  try {
    // Pin the verified directory for lstat and child processes even if its original path changes.
    const pinned = `/proc/${process.pid}/fd/${directory.fd}`
    if (await realpath(pinned).catch(() => undefined) !== cwd) return
    return await use(pinned)
  } finally {
    await directory.close()
  }
}

export async function workspaceRepositories(root: string, path?: string): Promise<SessionGitStatus> {
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  const defaultBranches = await catalogDefaultBranches(root)
  if (path !== undefined) {
    try {
      const repo = await withCheckout(root, path, cwd => inspectRepo(path, cwd, signal, defaultBranches))
      return repo ? { repositories: [repo], truncated: false } : { repositories: [], truncated: signal.aborted }
    } catch {
      return { repositories: [], truncated: true }
    }
  }
  const children = await directories(root)
  let truncated = children.truncated
  const catalog = join(root, "repositories")
  const catalogDir = await lstat(catalog).catch(() => null)
  const candidates = [root]
  if (catalogDir?.isDirectory()) {
    const owners = await directories(catalog)
    truncated ||= owners.truncated || owners.paths.length > 40
    for (const owner of owners.paths.slice(0, 40)) {
      if (signal.aborted || candidates.length >= 120) {
        truncated = true
        break
      }
      const projects = await directories(owner)
      truncated ||= projects.truncated
      candidates.push(...projects.paths)
    }
  }
  candidates.push(...children.paths)
  const repositories: SessionGitRepository[] = []
  const limit = Math.min(candidates.length, 160)
  truncated ||= limit < candidates.length
  for (let i = 0; i < limit; i += 8) {
    if (repositories.length >= 20 || signal.aborted) {
      truncated = true
      break
    }
    const batch = await Promise.all(candidates.slice(i, Math.min(i + 8, limit)).map(cwd => inspectRepo(relative(root, cwd) || ".", cwd, signal, defaultBranches).catch(() => {
      truncated = true
      return null
    })))
    repositories.push(...batch.filter(repo => repo !== null))
  }
  return { repositories: repositories.slice(0, 20), truncated: truncated || signal.aborted || repositories.length > 20 }
}

export class GitPatchError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

/** Reads the path that follows a porcelain v2 entry's fixed-width fields; paths may contain spaces. */
function entryPath(entry: string, fixedFields: number): string | undefined {
  let index = 0
  for (let field = 0; field < fixedFields; field++) {
    index = entry.indexOf(" ", index) + 1
    if (index === 0) return
  }
  return entry.slice(index) || undefined
}

const CHANGE_PATH_MAX = 1024

export function parseChangedFiles(output: string): SessionGitChanges {
  const files: SessionGitChange[] = []
  let truncated = false
  // A path longer than the shared schema allows is dropped as truncation, never sent to fail the whole response.
  const push = (file: string | undefined, status: SessionGitChange["status"], from?: string) => {
    if (!file) return
    if (file.length > CHANGE_PATH_MAX || (from !== undefined && from.length > CHANGE_PATH_MAX)) {
      truncated = true
      return
    }
    files.push({ file, status, ...(from === undefined ? {} : { from }) })
  }
  const fields = output.split("\0")
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]
    if (!entry || entry.startsWith("# ") || entry.startsWith("! ")) continue
    if (files.length >= SESSION_WORKSPACE_LIMITS.changedFiles) {
      truncated = true
      break
    }
    if (entry.startsWith("? ")) {
      push(entry.slice(2), "untracked")
    } else if (entry.startsWith("1 ")) {
      const xy = entry.slice(2, 4)
      push(entryPath(entry, 8), xy.includes("D") ? "deleted" : xy.includes("A") ? "added" : "modified")
    } else if (entry.startsWith("2 ")) {
      // A rename or copy entry carries its original path as the following NUL-separated field.
      const xy = entry.slice(2, 4)
      const file = entryPath(entry, 9)
      const from = fields[++i] || undefined
      // A copy leaves the original in place, so the destination is a new file, not a rename.
      if (xy.includes("C")) push(file, "added")
      else push(file, "renamed", from)
    } else if (entry.startsWith("u ")) {
      push(entryPath(entry, 10), "modified")
    }
  }
  return { files, truncated }
}

/** Lists a checkout's changed files, or undefined when the path is not a Git checkout anymore. */
export async function checkoutChanges(root: string, path: string): Promise<SessionGitChanges | undefined> {
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  return withCheckout(root, path, async cwd => {
    if (!await repositoryIdentity(cwd, signal).catch(() => undefined)) return undefined
    let output: string
    try {
      output = await git(cwd, [
        "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=dirty",
      ], gitEnv, undefined, signal)
    } catch (error) {
      // A worktree with more changes than the status buffer holds still reports, just incompletely.
      const failure = error as { code?: unknown; stdout?: unknown }
      if (failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error
      const partial = typeof failure.stdout === "string" ? failure.stdout : ""
      return { ...parseChangedFiles(partial.slice(0, partial.lastIndexOf("\0") + 1)), truncated: true }
    }
    return parseChangedFiles(output)
  })
}

const PATCH_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--binary"]
const RENAME_DIFF_FLAGS = [...PATCH_DIFF_FLAGS.filter(flag => flag !== "--no-renames"), "--find-renames"]

async function fileDiff(cwd: string, file: string, signal: AbortSignal, from?: string): Promise<Buffer> {
  const read = async (args: string[], env: NodeJS.ProcessEnv = gitEnv, patchOnExit1 = false): Promise<Buffer> => {
    try {
      const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args], {
        cwd, env, timeout: SESSION_GIT_TIMEOUTS.commandMs, signal,
        maxBuffer: SESSION_GIT_PATCH_LIMITS.maxBytes, encoding: "buffer",
      })
      return stdout
    } catch (error) {
      const failure = error as { code?: unknown; stdout?: Buffer }
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new GitPatchError("This file's patch is larger than 1 MiB. Commit and push the branch to review it on GitHub.", 413)
      }
      if (patchOnExit1 && failure.code === 1 && Buffer.isBuffer(failure.stdout)) return failure.stdout
      throw error
    }
  }
  // An unborn HEAD (no commits yet) still has stageable changes; diff those against the empty tree.
  // `--quiet --verify` exits 1 only for an unverifiable ref; other failures must stay errors.
  const base = await read(["rev-parse", "--quiet", "--verify", "HEAD"]).then(output => output.toString("latin1").trim(), error => {
    if ((error as { code?: unknown }).code !== 1) throw error
    return undefined
  }) ?? (await read(["hash-object", "-t", "tree", "/dev/null"])).toString("latin1").trim()
  const index = await read(["rev-parse", "--path-format=absolute", "--git-path", "index"])
  return withIsolatedGitObjects(cwd, async (bare, isolatedEnv) => {
    const env = { ...isolatedEnv, GIT_DIR: bare, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: index.toString().trimEnd() }
    // A rename request pairs both paths so the patch shows the actual edits, not a full addition.
    const flags = from ? RENAME_DIFF_FLAGS : PATCH_DIFF_FLAGS
    const paths = from
      ? [`:(literal)${from}`, `:(literal)${file}`, `:(exclude,literal)${from}/`, `:(exclude,literal)${file}/`]
      : [`:(literal)${file}`, `:(exclude,literal)${file}/`]
    const tracked = await read(["diff", ...flags, base, "--", ...paths], env)
    if (tracked.length) return tracked
    // Keep the original exclude rules, but do not let core.worktree redirect the lookup.
    const untracked = await read(["ls-files", "--others", "--exclude-standard", "-z", "--", `:(literal)${file}`], {
      ...gitEnv, GIT_WORK_TREE: cwd,
    })
    if (untracked.equals(Buffer.from(`${file}\0`))) {
      const created = await read(["diff", ...PATCH_DIFF_FLAGS, "--no-index", "--", "/dev/null", file], env, true)
      if (created.length) return created
    }
    throw new GitPatchError("This file has no changes in this checkout.", 404)
  }, signal)
}

export async function workspaceFilePatch(root: string, path: string, file: string, from?: string): Promise<Buffer> {
  if (file.length > 1024 || invalidRelativePath(file)) throw new GitPatchError("Invalid file path.", 400)
  if (from !== undefined && (from.length > 1024 || invalidRelativePath(from))) throw new GitPatchError("Invalid file path.", 400)
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  let patch: Buffer | undefined
  try {
    patch = await withCheckout(root, path, async cwd =>
      await repositoryIdentity(cwd, signal) ? fileDiff(cwd, file, signal, from) : undefined)
  } catch (error) {
    if (error instanceof GitPatchError) throw error
    throw new GitPatchError("Couldn't read the file's changes; try again.", 503)
  }
  if (!patch) throw new GitPatchError("The checkout changed. Refresh the Git status and try again.", 409)
  return patch
}

export class GitPushError extends Error {
  constructor(message: string, statusCode: 409, reason: RunnerGitPushConflictReason)
  constructor(message: string, statusCode: 403 | 404 | 502)
  constructor(message: string, readonly statusCode: number, readonly reason?: RunnerGitPushConflictReason) { super(message) }
}

export async function withIsolatedGitObjects<T>(cwd: string, use: (bare: string, env: NodeJS.ProcessEnv) => Promise<T>, signal?: AbortSignal) {
  const [objects, format, shallow] = await Promise.all([
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], gitEnv, undefined, signal),
    git(cwd, ["rev-parse", "--show-object-format"], gitEnv, undefined, signal),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"], gitEnv, undefined, signal),
  ])
  const bare = await mkdtemp(join(tmpdir(), "moyai-push-"))
  try {
    await git(bare, ["init", "--bare", `--object-format=${format.trim()}`], gitEnv, undefined, signal)
    await copyFile(shallow.trimEnd(), join(bare, "shallow")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    return await use(bare, { ...gitEnv, HOME: bare, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.trimEnd() })
  } finally {
    await rm(bare, { recursive: true, force: true })
  }
}

export async function exportLocalHandoff(root: string, input: LocalHandoffInput): Promise<Buffer> {
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  const localEnv = { ...gitEnv, GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }
  const changed = () => new GitPatchError("The checkout changed. Confirm the current branch and full HEAD SHA and try again.", 409)
  try {
    const patch = await withCheckout(root, input.path, async cwd => {
      const assertHead = async () => {
        const [branch, head] = await Promise.all([
          git(cwd, ["symbolic-ref", "--quiet", "HEAD"], localEnv, undefined, signal),
          git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], localEnv, undefined, signal),
        ]).catch(() => [])
        if (branch?.trimEnd() !== `refs/heads/${input.branch}` || head?.trimEnd() !== input.commit) throw changed()
      }
      if ((await repositoryIdentity(cwd, signal))?.toLowerCase() !== input.repository.toLowerCase()) throw changed()
      await assertHead()
      const bytes = await withIsolatedGitObjects(cwd, async (bare, isolatedEnv) => {
        const env = { ...localEnv, ...isolatedEnv }
        const base = await git(bare, ["rev-parse", "--quiet", "--verify", `${input.base}^{commit}`], env, undefined, signal)
          .then(output => output.trimEnd(), (error: { code?: unknown }) => {
            if (error.code === 1) return undefined
            throw error
          })
        if (base !== input.base || !await git(bare, ["merge-base", "--is-ancestor", base, input.commit], env, undefined, signal)
          .then(() => true, (error: { code?: unknown }) => {
            if (error.code === 1) return false
            throw error
          })) throw new GitPatchError("The base must be the full SHA of an available ancestor commit of HEAD.", 422)
        const { stdout } = await exec("git", ["diff", ...PATCH_DIFF_FLAGS, "--full-index", input.base, input.commit, "--"], {
          cwd: bare, env, signal, timeout: SESSION_GIT_TIMEOUTS.commandMs,
          maxBuffer: SESSION_GIT_PATCH_LIMITS.maxBytes, encoding: "buffer",
        })
        return stdout
      }, signal)
      await assertHead()
      if (!bytes.length) throw new GitPatchError("There are no committed changes between the base and HEAD.", 422)
      return bytes
    })
    if (!patch) throw changed()
    return patch
  } catch (error) {
    if (error instanceof GitPatchError) throw error
    if ((error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new GitPatchError("The committed patch is larger than 1 MiB and was not exported.", 413)
    }
    throw new GitPatchError("Could not export the committed patch. Try again shortly.", 503)
  }
}

export async function pushWorkspaceBranch(root: string, input: z.infer<typeof RunnerGitPush>) {
  const pushed = await withCheckout(root, input.path, cwd => pushCheckout(cwd, input))
  if (!pushed) throw new GitPushError("The checkout changed. Refresh the Git status and try again.", 409, "checkout_changed")
}

async function pushCheckout(cwd: string, input: z.infer<typeof RunnerGitPush>) {
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  const repository = await repositoryIdentity(cwd, signal).catch(() => undefined)
  const [branch, commit] = repository?.toLowerCase() === input.repository.toLowerCase()
    ? await Promise.all([
      git(cwd, ["symbolic-ref", "--quiet", "HEAD"], gitEnv, undefined, signal),
      git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], gitEnv, undefined, signal),
    ]).catch(() => [])
    : []
  if (branch?.trimEnd() !== `refs/heads/${input.branch}` || commit?.trimEnd() !== input.commit) {
    throw new GitPushError("The checkout changed. Refresh the Git status and try again.", 409, "checkout_changed")
  }
  // Keep credentials away from workspace Git config, remotes, helpers and hooks.
  await withIsolatedGitObjects(cwd, async (bare, isolatedEnv) => {
    const env = withGitHubCredentials({ ...isolatedEnv, GIT_ALLOW_PROTOCOL: "https" }, { GITHUB_TOKEN: input.token })
    await git(bare, [
      "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null", "push", "--porcelain", "--",
      `https://github.com/${input.repository}.git`, `${input.commit}:refs/heads/${input.branch}`,
    ], env, SESSION_GIT_TIMEOUTS.pushMs).catch((error: { stderr?: string; stdout?: string }) => {
      const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`
      if (/non-fast-forward|fetch first/i.test(output)) {
        throw new GitPushError("The remote branch has newer commits. Update your branch before opening a pull request.", 409, "non_fast_forward")
      }
      if (/authentication failed|requested URL returned error: 401/i.test(output)) {
        throw new GitPushError("GitHub rejected the push credentials. Reconnect your GitHub account and try again.", 403)
      }
      if (/repository not found|requested URL returned error: 404/i.test(output)) {
        throw new GitPushError("GitHub could not find this repository. Check your access and the GitHub App installation.", 404)
      }
      if (/permission|denied|403|protected branch|repository rule/i.test(output)) {
        throw new GitPushError("GitHub denied the push. Check Contents write access and branch protection rules.", 403)
      }
      throw new GitPushError("Could not push the branch to GitHub. Try again shortly.", 502)
    })
  })
  return true
}
