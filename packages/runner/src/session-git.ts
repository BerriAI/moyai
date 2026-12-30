import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { chmod, lstat, mkdtemp, open, opendir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { trace } from "@opentelemetry/api"
import { GitHubRepoName, GitRepoName, SESSION_GIT_PATCH_LIMITS, SESSION_GIT_TIMEOUTS, SESSION_WORKSPACE_LIMITS, type LocalHandoffInput, type RunnerGitPush, type RunnerGitPushConflictReason, type RunnerGitRebase, type SessionGitChange, type SessionGitChanges, type SessionGitRepository, type SessionGitStatus } from "@moyai/shared"
import { z } from "zod"
import { agentDirectoryMode, agentFileMode, agentIsolation, isolatedHarness } from "./agent-isolation.js"
import { injectRunnerTraceHeaders } from "./telemetry.js"

const exec = promisify(execFile)
const gitEnv = {
  PATH: process.env.PATH,
  LANG: "C",
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
}

async function gitCommand(cwd: string, args: string[], trusted = false) {
  const command = ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args]
  if (trusted) return { executable: "git", args: command }
  return isolatedHarness("git", agentIsolation ? ["-c", `safe.directory=${await realpath(cwd)}`, ...command] : command)
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = gitEnv, timeout = SESSION_GIT_TIMEOUTS.commandMs, signal?: AbortSignal, trusted = false) {
  const command = await gitCommand(cwd, args, trusted)
  const { stdout } = await exec(command.executable, command.args, {
    cwd, env, timeout, signal, maxBuffer: 2 * 1024 * 1024,
  })
  return stdout
}

/** Repository key for an origin remote: "owner/name" on GitHub, "host/group/project" on any other host. */
function repositoryKey(remote: string): string | undefined {
  const match = /^(?:https:\/\/|ssh:\/\/git@|git@)([^/:\s]+(?::\d{1,5}(?=\/))?)[/:]([^\s]+)$/i.exec(remote.trim())
  if (!match) return
  const host = match[1]!.toLowerCase()
  const path = match[2]!.replace(/\/$/, "").replace(/\.git$/i, "")
  const key = host === "github.com" ? GitHubRepoName.safeParse(path) : GitRepoName.safeParse(`${host}/${path}`)
  if (key.success) return key.data
}

const isGitHubKey = (key: string) => GitHubRepoName.safeParse(key).success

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

const CatalogRepository = z.object({ fullName: GitRepoName, defaultBranch: z.string().min(1).max(255) })

/** The catalog is agent-writable, so its default branches only advise the UI; the server re-checks before opening a pull request. */
async function catalogDefaultBranches(root: string): Promise<Map<string, string>> {
  const branches = new Map<string, string>()
  try {
    const data = await withCheckout(root, ".moyai", async cwd => {
      const file = await open(join(cwd, "repositories.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stats = await file.stat()
        if (!stats.isFile() || stats.nlink !== 1 || stats.size > 8 * 1024 * 1024) return
        const buffer = Buffer.alloc(stats.size)
        const { bytesRead } = await file.read(buffer)
        return JSON.parse(buffer.toString("utf8", 0, bytesRead)) as unknown
      } finally {
        await file.close()
      }
    })
    const catalog = z.object({ repositories: z.unknown().array() }).safeParse(data)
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

/** Checkouts on other hosts only count when the server put them in the catalog, so unrelated remotes stay ignored. */
async function repositoryIdentity(root: string, cwd: string, signal: AbortSignal, catalog?: Map<string, string>) {
  const dotGit = await lstat(join(cwd, ".git")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
    return null
  })
  if (!dotGit || (!dotGit.isDirectory() && !dotGit.isFile())) return
  const key = repositoryKey(await git(cwd, ["config", "--local", "--get", "remote.origin.url"], gitEnv, undefined, signal)
    .catch((error: { code?: unknown }) => {
      if (error.code !== 1) throw error
      return ""
    }))
  if (!key || isGitHubKey(key)) return key
  return (catalog ?? await catalogDefaultBranches(root)).has(key.toLowerCase()) ? key : undefined
}

async function inspectRepo(
  root: string, path: string, cwd: string, signal: AbortSignal, defaultBranches: Map<string, string>,
): Promise<SessionGitRepository | null> {
  if (signal.aborted) return null
  const readGit = (args: string[]) => git(cwd, args, gitEnv, undefined, signal)
  const repository = await repositoryIdentity(root, cwd, signal, defaultBranches).catch(() => undefined)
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
      const repo = await withCheckout(root, path, cwd => inspectRepo(root, path, cwd, signal, defaultBranches))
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
    const batch = await Promise.all(candidates.slice(i, Math.min(i + 8, limit)).map(cwd => inspectRepo(root, relative(root, cwd) || ".", cwd, signal, defaultBranches).catch(() => {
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
    if (!await repositoryIdentity(root, cwd, signal).catch(() => undefined)) return undefined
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
      const command = await gitCommand(cwd, args)
      const { stdout } = await exec(command.executable, command.args, {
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
    const env = { ...isolatedEnv, GIT_DIR: bare, GIT_WORK_TREE: ".", GIT_INDEX_FILE: index.toString().trimEnd() }
    // A rename request pairs both paths so the patch shows the actual edits, not a full addition.
    const flags = from ? RENAME_DIFF_FLAGS : PATCH_DIFF_FLAGS
    const paths = from
      ? [`:(literal)${from}`, `:(literal)${file}`, `:(exclude,literal)${from}/`, `:(exclude,literal)${file}/`]
      : [`:(literal)${file}`, `:(exclude,literal)${file}/`]
    const tracked = await read(["diff", ...flags, base, "--", ...paths], env)
    if (tracked.length) return tracked
    // Keep the original exclude rules, but do not let core.worktree redirect the lookup.
    const untracked = await read(["ls-files", "--others", "--exclude-standard", "-z", "--", `:(literal)${file}`], {
      ...gitEnv, GIT_WORK_TREE: ".",
    })
    if (untracked.equals(Buffer.from(`${file}\0`))) {
      const created = await read(["diff", ...PATCH_DIFF_FLAGS, "--no-index", "--", "/dev/null", file], env, true)
      if (created.length) return created
    }
    throw new GitPatchError("This file has no changes in this checkout.", 404)
  }, signal, "diff")
}

export async function workspaceFilePatch(root: string, path: string, file: string, from?: string): Promise<Buffer> {
  if (file.length > 1024 || invalidRelativePath(file)) throw new GitPatchError("Invalid file path.", 400)
  if (from !== undefined && (from.length > 1024 || invalidRelativePath(from))) throw new GitPatchError("Invalid file path.", 400)
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  let patch: Buffer | undefined
  try {
    patch = await withCheckout(root, path, async cwd =>
      await repositoryIdentity(root, cwd, signal) ? fileDiff(cwd, file, signal, from) : undefined)
  } catch (error) {
    if (error instanceof GitPatchError) throw error
    throw new GitPatchError("Couldn't read the file's changes; try again.", 503)
  }
  if (!patch) throw new GitPatchError("The checkout changed. Refresh the Git status and try again.", 409)
  return patch
}

type CheckoutMismatch = "path" | "repository" | "branch" | "head" | "unresolved"

export class GitPushError extends Error {
  constructor(message: string, statusCode: 409, reason?: RunnerGitPushConflictReason, checkoutMismatch?: CheckoutMismatch)
  constructor(message: string, statusCode: 413, reason: "request_body_limit")
  constructor(message: string, statusCode: 422, reason: "missing_objects")
  constructor(message: string, statusCode: 403 | 404 | 502, reason: "relay_authentication" | "relay_not_found" | "relay_denied" | "git_failed")
  constructor(message: string, readonly statusCode: number,
    readonly reason?: RunnerGitPushConflictReason | "relay_authentication" | "relay_not_found" | "relay_denied" | "git_failed" | "request_body_limit" | "missing_objects",
    readonly checkoutMismatch?: CheckoutMismatch) { super(message) }
}

export async function withIsolatedGitObjects<T>(cwd: string, use: (bare: string, env: NodeJS.ProcessEnv) => Promise<T>, signal?: AbortSignal, operation: "push" | "diff" | "rebase" = "push") {
  const [objects, format, shallow] = await Promise.all([
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], gitEnv, undefined, signal),
    git(cwd, ["rev-parse", "--show-object-format"], gitEnv, undefined, signal),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"], gitEnv, undefined, signal),
  ])
  const bare = await mkdtemp(join(tmpdir(), "moyai-push-"))
  try {
    const objectFormat = format.trim()
    if (objectFormat !== "sha1" && objectFormat !== "sha256") throw new Error("Unsupported Git object format")
    await git(bare, ["init", "--bare", "--template=", `--object-format=${objectFormat}`], gitEnv, undefined, signal, true)
    const reader = isolatedHarness(process.execPath, ["-e", `
      const fs = require("node:fs")
      try {
        const fd = fs.openSync(process.argv[1], fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        try {
          const stat = fs.fstatSync(fd)
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) process.exit(1)
          const bytes = Buffer.alloc(stat.size)
          process.stdout.write(bytes.subarray(0, fs.readSync(fd, bytes)))
        } finally {
          fs.closeSync(fd)
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    `, "--", shallow.trimEnd()])
    const { stdout: boundary } = await exec(reader.executable, reader.args, {
      env: gitEnv, signal, timeout: SESSION_GIT_TIMEOUTS.commandMs, maxBuffer: 2 * 1024 * 1024,
    })
    if (boundary) {
      const hash = new RegExp(`^[a-f0-9]{${objectFormat === "sha1" ? 40 : 64}}$`)
      if (!boundary.endsWith("\n") || !boundary.slice(0, -1).split("\n").every(line => hash.test(line))) {
        throw new Error("Invalid Git shallow boundary")
      }
      await writeFile(join(bare, "shallow"), boundary, { mode: agentFileMode })
    }
    if (agentIsolation && (operation === "diff" || operation === "rebase")) await chmod(bare, agentDirectoryMode)
    return await use(bare, { ...gitEnv, HOME: bare, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.trimEnd() })
  } finally {
    await rm(bare, { recursive: true, force: true })
  }
}

export async function exportLocalHandoff(root: string, input: LocalHandoffInput): Promise<Buffer> {
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.handoffMs)
  const localEnv = { ...gitEnv, GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }
  const changed = () => new GitPatchError("The checkout changed. Confirm the current branch and full HEAD SHA and try again.", 409)
  try {
    const patch = await withCheckout(root, input.path, async cwd => {
      const assertHead = async () => {
        const missingRef = (error: { code?: unknown }) => {
          if (error.code !== 1) throw error
          return ""
        }
        const [branch, head] = await Promise.all([
          git(cwd, ["symbolic-ref", "--quiet", "HEAD"], localEnv, undefined, signal).catch(missingRef),
          git(cwd, ["rev-parse", "--quiet", "--verify", "HEAD^{commit}"], localEnv, undefined, signal).catch(missingRef),
        ])
        if (branch.trimEnd() !== `refs/heads/${input.branch}` || head.trimEnd() !== input.commit) throw changed()
      }
      if ((await repositoryIdentity(root, cwd, signal))?.toLowerCase() !== input.repository.toLowerCase()) throw changed()
      await assertHead()
      const bytes = await withIsolatedGitObjects(cwd, async (bare, isolatedEnv) => {
        const env = { ...localEnv, ...isolatedEnv }
        const base = await git(bare, ["rev-parse", "--quiet", "--verify", `${input.base}^{commit}`], env, undefined, signal)
          .then(output => output.trimEnd(), (error: { code?: unknown }) => {
            if (error.code === 1) return undefined
            throw error
          })
        if (base !== input.base || !await git(bare, ["merge-base", "--is-ancestor", base, input.commit], env, SESSION_GIT_TIMEOUTS.handoffMs, signal)
          .then(() => true, (error: { code?: unknown }) => {
            if (error.code === 1) return false
            throw error
          })) throw new GitPatchError("The base must be the full SHA of an available ancestor commit of HEAD.", 422)
        const command = await gitCommand(bare, ["diff", ...PATCH_DIFF_FLAGS, "--full-index", input.base, input.commit, "--"])
        const { stdout } = await exec(command.executable, command.args, {
          cwd: bare, env, signal, timeout: SESSION_GIT_TIMEOUTS.handoffMs,
          maxBuffer: SESSION_GIT_PATCH_LIMITS.maxBytes, encoding: "buffer",
        })
        return stdout
      }, signal, "diff")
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
  const pushed = await withCheckout(root, input.path, cwd => pushCheckout(root, cwd, input))
  if (!pushed) throw new GitPushError("The checkout changed. Refresh the Git status and try again.", 409, "checkout_changed", "path")
}

function gitRelayEnv(isolatedEnv: NodeJS.ProcessEnv, url: URL, capability: string) {
  const headers = injectRunnerTraceHeaders()
  const env = { ...isolatedEnv, GIT_ALLOW_PROTOCOL: url.protocol.slice(0, -1),
    GIT_CONFIG_COUNT: String(1 + Object.keys(headers).length), GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${capability}` }
  Object.entries(headers).forEach(([name, value], index) => {
    Object.assign(env, { [`GIT_CONFIG_KEY_${index + 1}`]: "http.extraHeader", [`GIT_CONFIG_VALUE_${index + 1}`]: `${name}: ${value}` })
  })
  return env
}

/** More missing objects than this are left to the push, which then reports them instead of fetching them. */
const PUSH_MISSING_OBJECT_LIMIT = 1_000

/**
 * The push runs in a repository that cannot fetch on demand, so fetch what it needs first: the remote's tips, and
 * objects in the pushed range that a partial clone never downloaded.
 */
async function prefetchPushTips(bare: string, isolatedEnv: NodeJS.ProcessEnv, url: URL, input: z.infer<typeof RunnerGitPush>) {
  if (!input.readCapability) return
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.pushPrefetchMs)
  try {
    const env = gitRelayEnv(isolatedEnv, url, input.readCapability)
    const target = `refs/heads/${input.branch}`
    const remoteGit = (args: string[]) => git(bare, [
      "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null", ...args,
    ], env, SESSION_GIT_TIMEOUTS.pushPrefetchMs, signal, true)
    const localGit = (args: string[]) => git(bare, args, isolatedEnv, undefined, signal, true)
    const advertised = await remoteGit(["ls-remote", "--", url.href, "HEAD", target])
    const tips = new Map(advertised.trim().split("\n").flatMap(line => {
      const [oid, ref] = line.split("\t")
      return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid) && (ref === "HEAD" || ref === target) ? [[ref, oid] as const] : []
    }))
    const missing = (await Promise.all([...tips].map(async ([ref, oid]) => {
      const type = await localGit(["cat-file", "-t", oid]).catch(() => "")
      return type.trim() === "commit" ? undefined : ref
    }))).filter(ref => ref !== undefined)
    if (missing.length) {
      const shallow = (await localGit(["rev-parse", "--is-shallow-repository"])).trim() === "true"
      await localGit(["update-ref", "refs/moyai/local", input.commit])
      await remoteGit(["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
        ...(shallow ? ["--depth=1"] : []), "--", url.href,
        ...missing.map(ref => `${ref}:refs/moyai/${ref === "HEAD" ? "default" : "destination"}`),
      ])
    }
    // Without a remote tip to stop at, the walk would cover all of history, where a partial clone lacks most blobs.
    if (!tips.size) return
    const objects = (await localGit(["rev-list", "--objects", "--no-object-names", "--missing=print",
      input.commit, "--not", ...new Set(tips.values())])).split("\n")
      .flatMap(line => /^\?[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(line) ? [line.slice(1)] : [])
    if (!objects.length) return
    trace.getActiveSpan()?.setAttribute("moyai.git.push.missing_objects", objects.length)
    if (objects.length > PUSH_MISSING_OBJECT_LIMIT) return
    // As in Git's own on-demand fetch, offering no commits keeps the remote from assuming the checkout has these objects.
    await remoteGit(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--no-tags", "--no-write-fetch-head",
      "--no-auto-maintenance", "--recurse-submodules=no", "--", url.href, ...objects])
  } catch {
    const errorClass = signal.aborted ? "timeout" : "git_failed"
    trace.getActiveSpan()?.setAttribute("moyai.git.push.prefetch_error_class", errorClass)
    console.warn(JSON.stringify({ level: "warn", msg: "Git push prefetch failed", errorClass }))
  }
}

/** What Git and the remote said about a failed push, without the relay's address or credential. */
function pushFailureDetail(stderr: string, stdout: string, relay: { url: string; capability: string }) {
  const lines = `${stderr}\n${stdout}`.replaceAll(relay.url, "the remote").replaceAll(relay.capability, "[redacted]")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[^\P{Cc}\n]/gu, " ")
    .split("\n").map(line => line.trim()).filter(line => line && !/^(?:remote:|To the remote|Done|error: failed to push some refs.*)$/.test(line))
  return lines.join("\n").slice(0, 2_000)
}

async function pushCheckout(root: string, cwd: string, input: z.infer<typeof RunnerGitPush>) {
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  await verifyCheckoutHead(root, cwd, input, signal)
  const url = validateRelayUrl(input.relay.url, input.repository)
  await withIsolatedGitObjects(cwd, async (bare, isolatedEnv) => {
    await prefetchPushTips(bare, isolatedEnv, url, input)
    const env = gitRelayEnv(isolatedEnv, url, input.relay.capability)
    // GitHub may no longer advertise a shallow checkout's base. Without negotiation, Git would then send the whole tree.
    await git(bare, [
      "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null", "-c", "push.negotiate=true", "push", "--porcelain", "--",
      url.href, `${input.commit}:refs/heads/${input.branch}`,
    ], env, SESSION_GIT_TIMEOUTS.pushMs, undefined, true).catch((error: {
      stderr?: string; stdout?: string; killed?: boolean; signal?: NodeJS.Signals
    }) => {
      // A failed negotiation is optional and precedes the push; its errors must not be reported as the push's.
      const stderr = (error.stderr ?? "").split("push negotiation failed; proceeding anyway with push").at(-1)!
      const output = `${error.stdout ?? ""}\n${stderr}`
      const detail = pushFailureDetail(stderr, error.stdout ?? "", input.relay)
      if (/non-fast-forward|fetch first/i.test(output)) {
        throw new GitPushError("The remote branch has newer commits. Update your branch before opening a pull request.", 409, "non_fast_forward")
      }
      const relayStatus = /(?:requested URL returned error:|RPC failed; HTTP) ([45]\d\d)\b/i.exec(output)?.[1]
      if (relayStatus === "401" || (!relayStatus && /authentication failed/i.test(output))) {
        throw new GitPushError("GitHub rejected the push credentials. Reconnect your GitHub account and try again.", 403, "relay_authentication")
      }
      if (relayStatus === "404" || (!relayStatus && /repository not found/i.test(output))) {
        throw new GitPushError("GitHub could not find this repository. Check your access and the GitHub App installation.", 404, "relay_not_found")
      }
      if (relayStatus === "403" || (!relayStatus && /permission|denied|protected branch|repository rule/i.test(output))) {
        throw new GitPushError(pushDeniedMessage(
          output.replaceAll(input.relay.url, "the remote").replaceAll(input.relay.capability, "[redacted]")), 403, "relay_denied")
      }
      const span = trace.getActiveSpan()
      const timedOut = error.killed && error.signal === "SIGTERM"
      // Git could not build the pack, so nothing was sent. The disconnect it then reports is its own, not the relay's.
      if (!relayStatus && !timedOut && /^(?:fatal|error): (?:unable to read|Could not read|bad (?:tree|blob) object|missing (?:blob|tree|commit) object) '?[a-f0-9]{40,64}\b/m.test(stderr)) {
        span?.setAttribute("moyai.git.push.error_class", "missing_objects")
        throw new GitPushError(`Objects the push needs are missing from the checkout, for example files a partial clone never downloaded. In the checkout, list them with \`git rev-list --objects --missing=print ${input.commit} --not --remotes\`, fetch each id on a line that starts with ? using \`git fetch origin <id>...\`, then try again. Repeating the call without them fails the same way.`, 422, "missing_objects")
      }
      if (relayStatus) span?.setAttribute("moyai.git.push.relay_status", Number(relayStatus))
      span?.setAttribute("moyai.git.push.error_class", relayStatus === "413" ? "request_body_limit"
        : relayStatus ? "relay_http" : timedOut ? "git_timeout"
          : /failed to connect|could not resolve|connection reset|timed out|early EOF|unexpected disconnect|remote end hung up/i.test(output)
            ? "relay_transport" : "git_exit")
      if (relayStatus === "413") {
        throw new GitPushError("The push is too large for Moyai's Git relay (64 MiB limit). If your checkout is stale, fetch the latest base branch; if it is still out of date, rebase your commits before retrying. If your commits contain large files, remove them from the commits being pushed or share a patch instead.", 413, "request_body_limit")
      }
      const reason = timedOut
        ? `The push did not finish within ${SESSION_GIT_TIMEOUTS.pushMs / 1000} seconds.` : ""
      throw new GitPushError(["Could not push the branch to GitHub.", reason, detail && `Git said:\n${detail}`]
        .filter(Boolean).join(" "), 502, "git_failed")
    })
  })
  return true
}

export function pushDeniedMessage(output: string) {
  const cause = /repository rule|GH013/i.test(output) ? "a repository rule blocked the push"
    : /protected branch|GH006/i.test(output) ? "the branch is protected"
    : /permission to \S+ denied|write access to repository not granted|resource not accessible/i.test(output)
      ? "the credential lacks Contents write (push) access to this repository"
      : "the push credential was refused (it may lack Contents write access, or this turn's GitHub grant expired)"
  const remote = output.split("\n").filter(line => /^remote:/.test(line.trim()))
    .map(line => line.trim().replace(/^remote:\s*/, "")
      .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
      .replace(/\b(?:gh[pousr]_|github_pat_)\w+/g, "<token>")
      .replace(/\b(?:bearer|basic)\s+\S+|x-access-token:\S+/gi, "<token>")
      .replace(/[^\x20-\x7e]/g, "").trim())
    .filter(Boolean).join(" ")
  const detail = remote.length > 300 ? `${remote.slice(0, 297)}...` : remote
  return `GitHub denied the push: ${cause}.${detail ? ` GitHub said: ${detail}` : ""}`
}

function validateRelayUrl(relayUrl: string, repository: string) {
  const url = new URL(relayUrl)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    url.pathname !== `/api/internal/git/${repository}.git`) throw new GitPushError("Invalid Git relay.", 409)
  return url
}

async function verifyCheckoutHead(root: string, cwd: string, input: Pick<z.infer<typeof RunnerGitPush>, "repository" | "branch" | "commit">, signal: AbortSignal) {
  const repository = await repositoryIdentity(root, cwd, signal).catch(() => undefined)
  const [branch, commit] = repository?.toLowerCase() === input.repository.toLowerCase()
    ? await Promise.all([
      git(cwd, ["symbolic-ref", "--quiet", "HEAD"], gitEnv, undefined, signal),
      git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], gitEnv, undefined, signal),
    ]).catch(() => [])
    : []
  const mismatch = !repository ? "unresolved"
    : repository.toLowerCase() !== input.repository.toLowerCase() ? "repository"
    : !branch || !commit ? "unresolved"
    : branch.trimEnd() !== `refs/heads/${input.branch}` ? "branch"
    : commit.trimEnd() !== input.commit ? "head" : undefined
  if (mismatch) throw new GitPushError("The checkout changed. Refresh the Git status and try again.", 409, "checkout_changed", mismatch)
}

export async function rebaseWorkspaceBranch(root: string, input: z.infer<typeof RunnerGitRebase>): Promise<string> {
  const commit = await withCheckout(root, input.path, cwd => rebaseCheckout(root, cwd, input))
  if (!commit) throw new GitPushError("The checkout changed. Refresh the Git status and try again.", 409, "checkout_changed", "path")
  return commit
}

async function rebaseCheckout(root: string, cwd: string, input: z.infer<typeof RunnerGitRebase>): Promise<string> {
  const signal = AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs)
  await verifyCheckoutHead(root, cwd, input, signal)
  const url = validateRelayUrl(input.relay.url, input.repository)
  const dirtyTracked = (await git(cwd, [
    "status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=dirty",
  ], gitEnv, undefined, signal)).trim()
  if (dirtyTracked) {
    throw new GitPushError(
      "The remote branch has newer commits and the checkout has uncommitted changes. Commit or stash your changes, rebase onto the remote branch, and try again.",
      409, "rebase_dirty_worktree",
    )
  }
  const committer = (await git(cwd, ["log", "-1", "--format=%cn%x00%ce", input.commit], gitEnv, undefined, signal).catch(() => "")).trimEnd()
  const [committerName, committerEmail] = committer.split("\0")
  return withIsolatedGitObjects(cwd, async (bare, isolatedEnv) => {
    const fetchEnv = {
      ...isolatedEnv,
      GIT_ALLOW_PROTOCOL: url.protocol.slice(0, -1),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${input.relay.capability}`,
    }
    await git(bare, [
      "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null",
      "fetch", "--no-tags", "--", url.href, `refs/heads/${input.branch}:refs/heads/moyai-remote`,
    ], fetchEnv, SESSION_GIT_TIMEOUTS.pushMs, undefined, true).catch((error: { stderr?: string; stdout?: string }) => {
      const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`
      if (/authentication failed|requested URL returned error: 401/i.test(output)) {
        throw new GitPushError("GitHub rejected the credentials while fetching the remote branch. Reconnect your GitHub account and try again.", 403, "relay_authentication")
      }
      if (/repository not found|requested URL returned error: 404/i.test(output)) {
        throw new GitPushError("GitHub could not find this repository. Check your access and the GitHub App installation.", 404, "relay_not_found")
      }
      if (/permission|denied|403/i.test(output)) {
        throw new GitPushError("GitHub denied read access while fetching the remote branch.", 403, "relay_denied")
      }
      throw new GitPushError(
        `The remote branch has newer commits and automatic fetch failed. Fetch, rebase onto origin/${input.branch}, and try again.`,
        409, "rebase_failed",
      )
    })
    const remoteTip = (await git(bare, ["rev-parse", "--verify", "refs/heads/moyai-remote^{commit}"], isolatedEnv, undefined, undefined, true)).trim()
    const alreadyAncestor = await git(bare, ["merge-base", "--is-ancestor", remoteTip, input.commit], isolatedEnv, undefined, undefined, true)
      .then(() => true, () => false)
    if (alreadyAncestor) return input.commit
    const localMerge = (await git(bare, ["rev-list", "--merges", "--max-count=1", `${remoteTip}..${input.commit}`], isolatedEnv, undefined, undefined, true)).trim()
    if (localMerge) {
      throw new GitPushError(
        `The remote branch has newer commits and the local branch contains merge commits that automatic rebase cannot preserve safely. Fetch, rebase or merge origin/${input.branch} manually, and try again.`,
        409, "rebase_failed",
      )
    }
    const bundlePath = join(bare, "remote.bundle")
    await git(bare, ["bundle", "create", bundlePath, "refs/heads/moyai-remote", `^${input.commit}`], isolatedEnv, SESSION_GIT_TIMEOUTS.pushMs, undefined, true)
      .catch(() => {
        throw new GitPushError(
          `The remote branch has newer commits and automatic rebase could not prepare remote commits. Fetch, rebase onto origin/${input.branch}, and try again.`,
          409, "rebase_failed",
        )
      })
    await chmod(bundlePath, agentFileMode)
    // Re-check HEAD right before mutating the checkout in case the agent committed during fetch.
    await verifyCheckoutHead(root, cwd, input, AbortSignal.timeout(SESSION_GIT_TIMEOUTS.scanMs))
    await git(cwd, ["-c", "core.hooksPath=/dev/null", "fetch", "--no-tags", "--", bundlePath, "refs/heads/moyai-remote"], gitEnv, SESSION_GIT_TIMEOUTS.pushMs)
      .catch(() => {
        throw new GitPushError(
          `The remote branch has newer commits and automatic rebase could not import remote commits. Fetch, rebase onto origin/${input.branch}, and try again.`,
          409, "rebase_failed",
        )
      })
    await git(cwd, ["update-ref", `refs/remotes/origin/${input.branch}`, remoteTip], gitEnv, SESSION_GIT_TIMEOUTS.commandMs).catch(() => {})
    const rebaseEnv = {
      ...gitEnv,
      GIT_COMMITTER_NAME: committerName || "Moyai",
      GIT_COMMITTER_EMAIL: committerEmail || "moyai@users.noreply.github.com",
    }
    try {
      await git(cwd, [
        "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
        "rebase", "--", remoteTip, input.commit,
      ], rebaseEnv, SESSION_GIT_TIMEOUTS.pushMs)
    } catch (error) {
      await git(cwd, ["-c", "core.hooksPath=/dev/null", "rebase", "--abort"], rebaseEnv, SESSION_GIT_TIMEOUTS.commandMs).catch(() => {})
      const attached = await git(cwd, ["symbolic-ref", "-q", "HEAD"], gitEnv, SESSION_GIT_TIMEOUTS.commandMs).then(() => true, () => false)
      if (!attached) {
        await git(cwd, ["-c", "core.hooksPath=/dev/null", "switch", input.branch], gitEnv, SESSION_GIT_TIMEOUTS.commandMs).catch(() => {})
      }
      const failure = error as { stdout?: string; stderr?: string }
      const output = `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`
      if (/CONFLICT|could not apply|merge conflict|fix all conflicts/i.test(output)) {
        throw new GitPushError(
          `The remote branch has newer commits and automatic rebase hit conflicts. Fetch, rebase onto origin/${input.branch}, resolve conflicts, and try again.`,
          409, "rebase_conflict",
        )
      }
      throw new GitPushError(
        `The remote branch has newer commits and automatic rebase failed. Fetch, rebase onto origin/${input.branch}, and try again.`,
        409, "rebase_failed",
      )
    }
    const rebasedHead = (await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], gitEnv, SESSION_GIT_TIMEOUTS.commandMs)).trim()
    const casUpdated = await git(cwd, ["update-ref", `refs/heads/${input.branch}`, rebasedHead, input.commit], gitEnv, SESSION_GIT_TIMEOUTS.commandMs)
      .then(() => true, () => false)
    if (!casUpdated) {
      await git(cwd, ["-c", "core.hooksPath=/dev/null", "switch", input.branch], gitEnv, SESSION_GIT_TIMEOUTS.commandMs).catch(() => {})
      throw new GitPushError("The checkout changed while rebasing. Refresh the Git status and try again.", 409, "checkout_changed", "head")
    }
    await git(cwd, ["symbolic-ref", "HEAD", `refs/heads/${input.branch}`], gitEnv, SESSION_GIT_TIMEOUTS.commandMs)
    return rebasedHead
  }, undefined, "rebase")
}
