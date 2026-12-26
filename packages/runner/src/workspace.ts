import { execFile, execFileSync, spawn } from "node:child_process"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { promisify } from "node:util"
import { constants, createReadStream, createWriteStream } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { Agent } from "undici"
import { CHECKPOINT_UPLOAD_TIMEOUT_MS } from "@moyai/shared"
import { injectRunnerTraceHeaders } from "./telemetry.js"
import { workspacePreparationState } from "./workspace-preparation.js"
import { agentIsolation, isolatedHarness, signalIsolatedHarness, workspaceGitExecutable } from "./agent-isolation.js"

const execFileAsync = promisify(execFile)
const agentHome = "/home/moyai-agent"
const nativeStateEntry = ".moyai-private-native-state-v1"
const nativeHomePaths: Record<string, string[]> = {
  ".claude": [".claude/projects"],
  ".codex": [".codex/sessions", ".codex/archived_sessions"],
  // pi-acp reattaches session/load through its own session map beside the sessions.
  ".pi": [".pi/agent/sessions", ".pi/pi-acp"],
  // Copilot CLI reloads a session from its session-state directory alone.
  ".copilot": [".copilot/session-state"],
}

/**
 * Patterns excluded from durable workspace bundles so short-lived credentials
 * and secrets are never persisted to object storage.
 */
export const SECRET_EXCLUDE_PATTERNS = [
  ".env",
  "*.pem",
  "*.key",
  "*.p12",
  "credentials",
  "credentials.json",
  "secrets.json",
  ".git/credentials",
  ".netrc",
  ".npmrc",
  "node_modules",
]

/**
 * Package-manager download caches excluded from durable workspace bundles: they are
 * re-downloadable, and an agent home inside the workspace otherwise fills the bundle
 * with cached tarballs until archiving exceeds its deadline and the size cap.
 */
export const CACHE_EXCLUDE_PATTERNS = [
  ".npm/_cacache",
  ".cache/pip",
  ".cache/uv",
  ".cache/yarn",
  ".cache/pnpm",
  ".bun/install/cache",
]

const ambiguousNames = ["*credentials*", "*secret*"]
// The server rewrites the sender's saved memories every turn; checkpoints must not keep them.
const hardExcludes = [...SECRET_EXCLUDE_PATTERNS, ...CACHE_EXCLUDE_PATTERNS, ".codex/.tmp", ".moyai/memories", workspacePreparationState, `${workspacePreparationState}.*`]
const hardExcludeMatchers = hardExcludes.map(pattern => new RegExp(
  "(?:^|/)" + pattern.split("*").map(text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "(?:/|$)",
))
const gitPaths = [":(glob)**/.env.example", ...ambiguousNames.flatMap(name => [`:(glob)**/${name}`, `:(glob)**/${name}/**`])]
const pathOutput = { maxBuffer: 16 * 1024 * 1024, encoding: "buffer" } as const

function* nullPaths(output: Buffer) {
  for (let start = 0, end; (end = output.indexOf(0, start)) !== -1; start = end + 1) {
    if (start !== end) yield output.toString("latin1", start, end)
  }
}

function exitedNonzero(error: unknown): boolean {
  const code = (error as { code?: number | string }).code
  return typeof code === "number" && code !== 0
}

function stopIsolatedProcess(pid: number | undefined) {
  if (!pid) return
  signalIsolatedHarness(pid, "SIGKILL")
  try { process.kill(pid, "SIGKILL") } catch { /* Already exited or running as the agent UID. */ }
}

async function findGitMarkers(workspaceDir: string, signal?: AbortSignal): Promise<Buffer> {
  try {
    const { stdout } = await execFileAsync("find", [
      ".", "-ignore_readdir_race",
      "-name", "node_modules", "-prune", "-o",
      "-path", "*/.codex/.tmp", "-prune", "-o",
      "-name", ".git", "-prune", "(", "-type", "d", "-o", "-type", "f", "-o", "-type", "l", ")", "-print0",
    ], { ...pathOutput, cwd: workspaceDir, signal })
    return stdout
  } catch (error) {
    signal?.throwIfAborted()
    const { stdout } = error as { stdout?: Buffer }
    if (exitedNonzero(error) && Buffer.isBuffer(stdout)) return stdout
    throw error
  }
}

// Runs Git in one workspace repository as the agent, without its hooks or fsmonitor.
async function workspaceGit(dir: Buffer, signal?: AbortSignal) {
  const cwd = dir.toString("utf8")
  // execFile only accepts a UTF-8 cwd; use an open directory descriptor for raw names.
  const handle = dir.equals(Buffer.from(cwd)) ? undefined : await open(dir)
  const options = {
    ...pathOutput,
    cwd: handle ? `/proc/${process.pid}/fd/${handle.fd}` : cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  }
  const config = [...(agentIsolation ? ["workspace-git"] : []), "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"]
  const git = async (args: string[], input?: Buffer) => {
    signal?.throwIfAborted()
    // execFile cannot signal the agent UID; start Git in its own group for the isolation helper.
    const command = agentIsolation
      ? execFileAsync("/usr/bin/setsid", [workspaceGitExecutable, ...config, ...args], options)
      : execFileAsync(workspaceGitExecutable, [...config, ...args], { ...options, signal })
    command.child.stdin?.on("error", () => {})
    command.child.stdin?.end(input)
    if (!agentIsolation) return command
    const stop = () => stopIsolatedProcess(command.child.pid)
    signal?.addEventListener("abort", stop, { once: true })
    try {
      return await command
    } finally {
      signal?.removeEventListener("abort", stop)
      signal?.throwIfAborted()
    }
  }
  return { git, close: () => handle?.close() }
}

async function indexedPaths(dir: Buffer, signal?: AbortSignal): Promise<string[]> {
  const { git, close } = await workspaceGit(dir, signal)
  try {
    let files: Buffer
    try {
      ({ stdout: files } = await git(["ls-files", "-z", "--cached", "--", ...gitPaths]))
    } catch (error) {
      signal?.throwIfAborted()
      if (exitedNonzero(error)) return []
      throw error
    }
    if (!files.length) return []
    const { stdout: unstagedAdds } = await git([
      "diff", "--name-only", "--diff-filter=A", "-z", "--ita-invisible-in-index",
      "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--", ...gitPaths,
    ])
    const intentToAdd = new Set(nullPaths(unstagedAdds))
    return [...nullPaths(files)].filter(file => !intentToAdd.has(file))
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  } finally {
    await close()
  }
}

async function trackedWorkspacePaths(workspaceDir: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted()
  const root = (await realpath(workspaceDir, { encoding: "buffer" })).toString("latin1")
  const tracked = new Set<string>()
  for (const marker of nullPaths(await findGitMarkers(workspaceDir, signal))) {
    signal?.throwIfAborted()
    const cwd = join(root, dirname(marker))
    let files: string[]
    try {
      files = await indexedPaths(Buffer.from(cwd, "latin1"), signal)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EACCES" && (error as NodeJS.ErrnoException).syscall === "open") continue
      throw error
    }
    for (const file of files) {
      signal?.throwIfAborted()
      const parts = file.split("/")
      if (parts.some(part => !part || part === "." || part === ".." || part === ".git")) continue
      if (parts.some((part, i) => part.startsWith(".env.") && (part !== ".env.example" || i !== parts.length - 1))) continue
      const path = join(cwd, file)
      const target = relative(root, path)
      if (hardExcludeMatchers.some(pattern => pattern.test(target))) continue
      const bytes = Buffer.from(path, "latin1")
      try {
        if ((await lstat(bytes)).isFile() && bytes.equals(await realpath(bytes, { encoding: "buffer" }))) {
          tracked.add(`./${target}`)
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") throw error
      }
    }
  }
  return Buffer.from([...tracked].map(path => `${path}\0`).join(""), "latin1")
}

// GNU tar exits with status 1 when a file is modified while being archived; the archive
// then holds an unfaithful copy of that file, and --ignore-failed-read does not cover
// this outcome. The warning text is matched under LC_ALL=C (set on the invocation) so a
// localized tar message cannot hide the transient case.
const TAR_FILE_CHANGED_MESSAGE = ": file changed as we read it"
const BUNDLE_TAR_ATTEMPTS = 3
const BUNDLE_TAR_RETRY_DELAY_MS = 150

async function archiveAsAgent(args: string[], manifest: Buffer, path: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const tar = isolatedHarness("tar", args)
  const child = spawn(tar.executable, tar.args, {
    detached: true,
    env: { PATH: process.env.PATH, LC_ALL: "C" },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-64 * 1024) })
  child.stdin.on("error", () => {})
  child.stdin.end(manifest)
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", code => code === 0 ? resolve() : reject(Object.assign(new Error("Could not archive the workspace"), { code, stderr })))
  })
  const stop = () => stopIsolatedProcess(child.pid)
  signal?.addEventListener("abort", stop, { once: true })
  try {
    await Promise.all([exit, pipeline(child.stdout, createWriteStream(path, { mode: 0o600 }), { signal })])
  } catch (error) {
    if (!signal?.aborted) stop()
    await exit.catch(() => {})
    signal?.throwIfAborted()
    throw error
  } finally {
    signal?.removeEventListener("abort", stop)
  }
}

function changedWhileArchiving(error: unknown): boolean {
  const { code, stderr } = error as { code?: unknown; stderr?: unknown }
  return code === 1 && typeof stderr === "string" && stderr.includes(TAR_FILE_CHANGED_MESSAGE)
}

type WorkspaceBundle = { path: string; bytes: number }

const zstdMagic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
let zstdAvailable: boolean | undefined

function archiveArgs() {
  if (zstdAvailable === undefined) {
    try {
      execFileSync("zstd", ["--version"], { stdio: "ignore" })
      zstdAvailable = true
    } catch {
      zstdAvailable = false
    }
  }
  return zstdAvailable ? ["-I", "zstd -1 -T0", "-cf"] : ["-czf"]
}

function extractArgs(prefix: Buffer, toStdout = false) {
  const mode = toStdout ? "-xO" : "-x"
  return prefix.subarray(0, zstdMagic.length).equals(zstdMagic)
    ? ["-I", "zstd -d", mode + "f"]
    : [mode + "zf"]
}

async function fileExtractArgs(path: string, toStdout = false) {
  const file = await open(path, "r")
  try {
    const prefix = Buffer.alloc(zstdMagic.length)
    const { bytesRead } = await file.read(prefix)
    return extractArgs(prefix.subarray(0, bytesRead), toStdout)
  } finally {
    await file.close()
  }
}

async function sealNativeState(scratch: string, extraPaths: string[], key: string, signal?: AbortSignal) {
  const targets = [...new Set(extraPaths.flatMap(path => nativeHomePaths[path] ?? []))]
  if (!targets.length) return false
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64url"), nonce)
  const archive = join(scratch, "native.tar")
  await archiveAsAgent([
    ...archiveArgs(), "-", "--ignore-failed-read",
    ...hardExcludes.concat(ambiguousNames, ".env.*", "auth.json", "*.lock").flatMap(p => ["--exclude", p]),
    "-C", agentHome, ...targets,
  ], Buffer.alloc(0), archive, signal)
  const sealed = join(scratch, nativeStateEntry)
  await writeFile(sealed, nonce, { mode: 0o640 })
  await pipeline(createReadStream(archive), cipher, createWriteStream(sealed, { flags: "a" }), { signal })
  const file = await open(sealed, "a")
  try { await file.write(cipher.getAuthTag()) }
  finally { await file.close() }
  await chmod(scratch, 0o750)
  await chmod(sealed, 0o640)
  return true
}

export async function createWorkspaceBundle<T>(
  workspaceDir: string,
  extraPaths: string[],
  use: (bundle: WorkspaceBundle) => Promise<T>,
  archiveDeadline?: number,
  nativeStateKey?: string,
  signal?: AbortSignal,
): Promise<T> {
  let archiveSignal = signal
  if (archiveDeadline !== undefined) {
    const remainingMs = Math.ceil(archiveDeadline - performance.now())
    if (remainingMs <= 0) throw new DOMException("Workspace archive timed out", "TimeoutError")
    const timeout = AbortSignal.timeout(Math.min(remainingMs, 2 ** 31 - 1))
    archiveSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  }
  archiveSignal?.throwIfAborted()
  await mkdir(workspaceDir, { recursive: true })
  const scratch = await mkdtemp(join(tmpdir(), "moyai-checkpoint-"))
  const outPath = join(scratch, "workspace.tar.gz")
  // Codex refreshes its plugin cache in the background, even between turns.
  const excludeArgs = hardExcludes.flatMap((p) => ["--exclude", p])
  const targets = [".", ...extraPaths.filter((p) => p && !p.startsWith("/") && !p.includes(".."))]
  try {
    const hasNativeState = agentIsolation && nativeStateKey && await sealNativeState(scratch, extraPaths, nativeStateKey, archiveSignal)
    const tracked = await trackedWorkspacePaths(workspaceDir, archiveSignal)
    const manifest = join(scratch, "tracked")
    if (!agentIsolation) await writeFile(manifest, tracked)
    const tarArgs = [
      ...archiveArgs(),
      agentIsolation ? "-" : outPath,
      ...(hasNativeState ? ["-C", scratch, nativeStateEntry] : []),
      ...excludeArgs,
      "--exclude=./" + nativeStateEntry,
      "--ignore-failed-read",
      "-C",
      workspaceDir,
      // GNU tar applies exclusions to subsequent inputs; hard exclusions apply to both.
      "--no-recursion", "--null", "-T", agentIsolation ? "-" : manifest, "--recursion",
      ...[".env.*", ...ambiguousNames].flatMap(pattern => ["--exclude", pattern]),
      ...new Set(targets),
    ]
    for (let attempt = 1; ; attempt++) {
      const startedAt = performance.now()
      try {
        archiveSignal?.throwIfAborted()
        if (agentIsolation) await archiveAsAgent(tarArgs, tracked, outPath, archiveSignal)
        else await execFileAsync("tar", tarArgs, { env: { ...process.env, LC_ALL: "C" }, signal: archiveSignal })
        break
      } catch (error) {
        archiveSignal?.throwIfAborted()
        // A concurrent write during the snapshot is transient: retry the whole archive
        // rather than uploading the unfaithful one. Any other failure stays fatal.
        if (!changedWhileArchiving(error) || attempt >= BUNDLE_TAR_ATTEMPTS) throw error
        const finishedAt = performance.now()
        const durationMs = finishedAt - startedAt
        if (archiveDeadline !== undefined && archiveDeadline - finishedAt < BUNDLE_TAR_RETRY_DELAY_MS + durationMs) throw error
        await delay(BUNDLE_TAR_RETRY_DELAY_MS, undefined, { signal: archiveSignal }).catch(error => {
          archiveSignal?.throwIfAborted()
          throw error
        })
        if (archiveDeadline !== undefined && archiveDeadline - performance.now() < durationMs) throw error
      }
    }
    const { size: bytes } = await stat(outPath)
    archiveSignal?.throwIfAborted()
    return await use({ path: outPath, bytes })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// The transient codes Node's own fs.rm maxRetries handling retries.
const TRANSIENT_RM_CODES = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"])
const CLEAR_WORKSPACE_ATTEMPTS = 3
const CLEAR_WORKSPACE_RETRY_DELAY_MS = 100

/**
 * Empties the workspace ahead of a checkpoint extraction or a fresh-workspace fallback.
 *
 * Recursive fs.rm performs zero retries by default, and its final rmdir fails with
 * ENOTEMPTY when an entry appears after rm has enumerated and removed the directory's
 * children. Each retry re-enumerates the surviving entries, so a late write is picked
 * up on the next pass. Exhaustion or a permanent error still rejects, so a restore
 * never extracts into a partially cleared workspace.
 */
export async function clearWorkspace(workspaceDir: string, rmEntry: typeof rm = rm): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const entries = await readdir(workspaceDir)
    const failures = (await Promise.allSettled(
      entries.map((entry) => rmEntry(join(workspaceDir, entry), { recursive: true, force: true })),
    )).flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []))
    if (failures.length === 0) return
    const permanent = failures.find(
      (failure) => !TRANSIENT_RM_CODES.has((failure as NodeJS.ErrnoException)?.code ?? ""),
    )
    if (permanent !== undefined || attempt >= CLEAR_WORKSPACE_ATTEMPTS) throw permanent ?? failures[0]
    await delay(CLEAR_WORKSPACE_RETRY_DELAY_MS)
  }
}

// A bundle never carries a working file that a secret exclusion matches, tracked or not.
// Dotenv files stay out of a restore even when tracked.
const dotenvNames = [".env", ".env.*"]
const excludedTrackedPaths = [
  ...hardExcludes.filter(name => !dotenvNames.includes(name)).flatMap(name => [`:(glob)**/${name}`, `:(glob)**/${name}/**`]),
  ...dotenvNames.flatMap(name => [`:(exclude,glob)**/${name}`, `:(exclude,glob)**/${name}/**`]),
]
const RESTORE_TRACKED_TIMEOUT_MS = 30_000

/**
 * Writes back the tracked files a restore left out because a secret exclusion matched
 * their path, such as a source directory named `credentials`. They come from the Git
 * index the bundle already holds, so no excluded working file is ever persisted, and an
 * edit that was never staged is not recovered. Dotenv files are never written back, nor
 * is an intent-to-add entry, nor a file with a content filter, so no command the
 * repository configures runs.
 * Best effort: a restore never fails here.
 */
export async function restoreExcludedTrackedFiles(workspaceDir: string, signal?: AbortSignal): Promise<void> {
  const limit = AbortSignal.timeout(RESTORE_TRACKED_TIMEOUT_MS)
  const bounded = signal ? AbortSignal.any([signal, limit]) : limit
  try {
    const root = (await realpath(workspaceDir, { encoding: "buffer" })).toString("latin1")
    for (const marker of nullPaths(await findGitMarkers(workspaceDir, bounded))) {
      const { git, close } = await workspaceGit(Buffer.from(join(root, dirname(marker)), "latin1"), bounded)
      try {
        const { stdout: missing } = await git(["ls-files", "-z", "--deleted", "--", ...excludedTrackedPaths])
        if (!missing.length) continue
        // An intent-to-add entry has no content in the index: it is a staged add only when made visible.
        const stagedAdds = async (ita: string) => new Set(nullPaths((await git([
          "diff", "--cached", "--name-only", "--diff-filter=A", "-z", ita,
          "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--", ...excludedTrackedPaths,
        ])).stdout))
        const withContent = await stagedAdds("--ita-invisible-in-index")
        const intentToAdd = new Set([...await stagedAdds("--ita-visible-in-index")].filter(path => !withContent.has(path)))
        // check-attr -z answers with path, attribute and value for each path.
        const { stdout: attributes } = await git(["check-attr", "-z", "--stdin", "filter"], missing)
        const fields = [...nullPaths(attributes)]
        const plain = fields.filter((path, i) => i % 3 === 0 && !intentToAdd.has(path) && ["unspecified", "unset"].includes(fields[i + 2]!))
        if (plain.length) await git(["checkout-index", "-z", "--stdin"], Buffer.from(plain.map(path => `${path}\0`).join(""), "latin1"))
      } catch {
        // An unusable repository keeps its other files; the next repository still gets its own.
      } finally {
        await close()
      }
    }
  } catch {
    // Listing repositories failed or ran out of time: the restore stands as extracted.
  }
  signal?.throwIfAborted()
}

export async function extractWorkspaceBundle(
  workspaceDir: string,
  bundle: WorkspaceBundle,
  emptyWorkspace = false,
): Promise<void> {
  await mkdir(workspaceDir, { recursive: true })
  if (!agentIsolation) {
    await execFileAsync("tar", [...await fileExtractArgs(bundle.path), bundle.path, "-C", workspaceDir, "--exclude=" + nativeStateEntry])
  } else {
    await extractAsAgent(workspaceDir, bundle.path, ["--exclude=" + nativeStateEntry, "--mode=g+rwX"],
      emptyWorkspace ? "--skip-old-files" : "--no-overwrite-dir")
  }
  await restoreExcludedTrackedFiles(workspaceDir)
}

async function extractAsAgent(destination: string, path: string, args: string[] = [], existing = "--no-overwrite-dir") {
  await extractTar(destination, createReadStream(path), ["--no-same-owner", "--no-same-permissions", existing, ...args])
}

async function extractTar(destination: string, source: Readable, args: string[], signal?: AbortSignal) {
  if (source.errored) throw source.errored
  let bytes = 0
  await pipeline(source, async chunks => {
    const iterator = chunks[Symbol.asyncIterator]()
    const first: Uint8Array[] = []
    const prefix = Buffer.alloc(zstdMagic.length)
    let length = 0
    while (length < prefix.length) {
      const chunk = await iterator.next()
      if (chunk.done) break
      const bytes: Uint8Array = chunk.value
      first.push(bytes)
      const signature = bytes.subarray(0, prefix.length - length)
      prefix.set(signature, length)
      length += signature.length
    }
    const tar = isolatedHarness("tar", [...extractArgs(prefix.subarray(0, length)), "-", "-C", destination, ...args])
    const extracting = execFileAsync(tar.executable, tar.args, { env: { PATH: process.env.PATH } })
    async function* archive() {
      for (const chunk of first) {
        bytes += chunk.length
        yield chunk
      }
      for (let chunk = await iterator.next(); !chunk.done; chunk = await iterator.next()) {
        bytes += chunk.value.length
        yield chunk.value
      }
    }
    try {
      await Promise.all([extracting, pipeline(archive(), extracting.child.stdin!, { signal })])
    } catch (error) {
      extracting.child.kill()
      await extracting.catch(() => {})
      throw error
    }
  }, { signal })
  return bytes
}

export async function extractWorkspaceStream(workspaceDir: string, source: Readable, nativeStateKey?: string, signal?: AbortSignal) {
  const sealed = join(workspaceDir, nativeStateEntry)
  const args = agentIsolation ? ["--no-same-owner", "--no-same-permissions", "--skip-old-files", "--mode=g+rwX"] : []
  if (!nativeStateKey) args.push("--exclude=" + nativeStateEntry)
  try {
    const started = performance.now()
    const bytes = await extractTar(workspaceDir, source, args, signal)
    await restoreExcludedTrackedFiles(workspaceDir, signal)
    const extractMs = performance.now() - started
    if (!nativeStateKey) return { bytes, extractMs, nativeMs: 0, nativeRestored: false }
    const nativeStarted = performance.now()
    signal?.throwIfAborted()
    const info = await lstat(sealed).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    })
    if (info && !info.isFile()) throw new Error("Checkpoint native state is not a regular file.")
    const nativeRestored = info ? await restoreSealedNativeState(sealed, nativeStateKey) : false
    return { bytes, extractMs, nativeMs: performance.now() - nativeStarted, nativeRestored }
  } finally {
    if (nativeStateKey) await rm(sealed, { recursive: true, force: true })
  }
}

export async function restoreNativeState(bundle: WorkspaceBundle, key: string): Promise<boolean> {
  const scratch = await mkdtemp(join(tmpdir(), "moyai-native-restore-"))
  try {
    const sealed = join(scratch, "sealed")
    const tar = spawn("tar", [...await fileExtractArgs(bundle.path, true), bundle.path, "--occurrence=1", nativeStateEntry], {
      env: { PATH: process.env.PATH, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"],
    })
    let errors = ""
    tar.stderr.setEncoding("utf8").on("data", text => { errors = (errors + text).slice(-4096) })
    const exit = new Promise<number | null>((resolve, reject) => {
      tar.once("error", reject)
      tar.once("close", resolve)
    })
    const [code] = await Promise.all([exit, pipeline(tar.stdout, createWriteStream(sealed, { mode: 0o600 }))])
    if (code !== 0) {
      if (errors.includes(nativeStateEntry + ": Not found in archive")) return false
      throw new Error("Could not read checkpoint native state.")
    }
    return await restoreSealedNativeState(sealed, key)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function restoreSealedNativeState(sealed: string, key: string): Promise<boolean> {
  const scratch = await mkdtemp(join(tmpdir(), "moyai-native-state-"))
  try {
    const file = await open(sealed, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const archive = join(scratch, "native.tar")
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Error("Checkpoint native state is not a regular file.")
      const size = info.size
      if (size <= 28) return false
      const nonce = Buffer.alloc(12), tag = Buffer.alloc(16)
      await file.read(nonce, 0, nonce.length, 0)
      await file.read(tag, 0, tag.length, size - tag.length)
      const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64url"), nonce)
      decipher.setAuthTag(tag)
      await pipeline(file.createReadStream({ start: nonce.length, end: size - tag.length - 1, autoClose: false }),
        decipher, createWriteStream(archive, { mode: 0o600 }))
    } catch (error) {
      if (error instanceof Error && error.message === "Unsupported state or unable to authenticate data") return false
      throw error
    } finally { await file.close() }
    await extractAsAgent(agentHome, archive)
    return true
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export function checkpointOrigins(values: string[]): ReadonlySet<string> {
  return new Set(values.map(value => {
    const url = new URL(value.trim())
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new Error("Expected a checkpoint origin")
    return url.origin
  }))
}

function assertBundleUrl(parsed: URL): void {
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "file:") {
    throw new Error(`Unsupported checkpoint URL protocol: ${parsed.protocol}`)
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const host = parsed.hostname.toLowerCase()
    if (
      host === "169.254.169.254" ||
      host.startsWith("169.254.") ||
      host === "metadata.google.internal" ||
      host === "[fd00:ec2::254]"
    ) {
      throw new Error(`Disallowed checkpoint host: ${parsed.hostname}`)
    }
    if (parsed.username || parsed.password) throw new Error("Checkpoint URL must not contain credentials")
  }
}

// Selects the destination from the configured allowlist (never from the request URL) and copies only
// the already-normalized path and presigned query onto it, so the approved origin cannot change.
function trustedCheckpointUrl(parsed: URL, allowed: ReadonlySet<string>): URL {
  for (const origin of allowed) {
    if (origin !== parsed.origin) continue
    const trusted = new URL(origin)
    trusted.pathname = parsed.pathname
    trusted.search = parsed.search
    return trusted
  }
  throw new Error("Checkpoint origin is not allowed")
}

/**
 * A streamed PUT to the relay gets no response until the relay finishes storing it, which can exceed undici's
 * default 300s headers/body timeouts. The upload's AbortSignal is the only deadline.
 */
export const checkpointUploadDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 })

export async function uploadBundle(url: string, bundle: WorkspaceBundle, allowed: ReadonlySet<string>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const parsed = new URL(url)
  assertBundleUrl(parsed)
  if (parsed.protocol === "file:") {
    const filePath = fileURLToPath(parsed)
    const parent = dirname(filePath)
    await mkdir(parent, { recursive: true })
    signal?.throwIfAborted()
    const scratch = await mkdtemp(join(parent, ".moyai-upload-"))
    const partial = join(scratch, "bundle")
    try {
      await pipeline(createReadStream(bundle.path), createWriteStream(partial, { mode: 0o600 }), { signal })
      signal?.throwIfAborted()
      await rename(partial, filePath)
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
    return
  }
  const target = trustedCheckpointUrl(parsed, allowed)
  const body = createReadStream(bundle.path)
  const timeout = AbortSignal.timeout(CHECKPOINT_UPLOAD_TIMEOUT_MS)
  const options = {
    method: "PUT", redirect: "error" as const, duplex: "half" as const,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    dispatcher: checkpointUploadDispatcher,
    headers: injectRunnerTraceHeaders({ "content-type": "application/gzip", "content-length": String(bundle.bytes) }),
    body,
  }
  try {
    const res = await fetch(target, options)
    if (!res.ok) {
      throw new Error(`Checkpoint upload failed (${res.status}): ${await res.text()}`)
    }
    await res.body?.cancel()
  } finally {
    body.destroy()
  }
}

export class CheckpointObjectMissing extends Error {
  constructor() {
    super("Checkpoint not found")
  }
}

/**
 * Checkpoint downloads are idempotent GETs, so a transient relay failure (a 5xx from a
 * database connection timeout, a dropped connection) is retried a bounded number of times
 * before the turn fails. The retry happens here, before any workspace mutation and without
 * touching sandbox acquisition: the caller's `use` callback only runs on a successful response.
 */
export interface CheckpointDownloadRetry {
  /** Total attempts, including the first one. */
  attempts: number
  baseDelayMs: number
  maxDelayMs: number
}

export const CHECKPOINT_DOWNLOAD_RETRY: CheckpointDownloadRetry = { attempts: 4, baseDelayMs: 500, maxDelayMs: 4_000 }

const retryableDownloadStatus = new Set([408, 429, 500, 502, 503, 504])

// fetch wraps connection resets and timeouts in a TypeError; aborts surface as DOMException.
const retryableNetworkError = (error: unknown) => error instanceof TypeError

async function checkpointResponseBody(target: URL, signal?: AbortSignal, retry: CheckpointDownloadRetry = CHECKPOINT_DOWNLOAD_RETRY) {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted()
    const backoff = async () => {
      await delay(Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1)), undefined, { signal })
    }
    let res: Response
    try {
      res = await fetch(target, { redirect: "error", signal })
    } catch (error) {
      if (attempt >= retry.attempts || !retryableNetworkError(error)) throw error
      await backoff()
      continue
    }
    if (res.ok && res.body) return res.body
    let body: string
    try {
      body = await res.text()
    } catch (error) {
      // The connection dropped while reading the error body: as transient as the
      // failed response itself, so it must not bypass the remaining attempts.
      if (signal?.aborted || attempt >= retry.attempts) throw error
      await backoff()
      continue
    }
    if (res.status === 404 && (
      body === '{"error":"Checkpoint not found"}' || /<Error>\s*<Code>NoSuchKey<\/Code>/.test(body)
    )) throw new CheckpointObjectMissing()
    if (attempt < retry.attempts && retryableDownloadStatus.has(res.status)) {
      await backoff()
      continue
    }
    throw new Error(`Checkpoint download failed (${res.status}): ${body}`)
  }
}

async function useBundleStream<T>(body: Readable, use: (body: Readable) => Promise<T>): Promise<T> {
  body.on("error", () => {})
  try {
    const result = await use(body)
    if (body.errored) throw body.errored
    return result
  } finally {
    body.destroy()
  }
}

export async function streamBundle<T>(
  url: string,
  allowed: ReadonlySet<string>,
  use: (body: Readable) => Promise<T>,
  signal?: AbortSignal,
  retry?: CheckpointDownloadRetry,
): Promise<T> {
  const parsed = new URL(url)
  assertBundleUrl(parsed)
  signal?.throwIfAborted()
  if (parsed.protocol === "file:") {
    const file = await open(fileURLToPath(parsed), constants.O_RDONLY | constants.O_NONBLOCK).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CheckpointObjectMissing()
      throw error
    })
    try {
      if (!(await file.stat()).isFile()) throw new Error("Checkpoint is not a regular file.")
      return await useBundleStream(file.createReadStream(), use)
    } finally { await file.close() }
  }
  const response = await checkpointResponseBody(trustedCheckpointUrl(parsed, allowed), signal, retry)
  return useBundleStream(Readable.fromWeb(response), use)
}

export async function downloadBundle<T>(
  url: string,
  allowed: ReadonlySet<string>,
  use: (bundle: WorkspaceBundle) => Promise<T>,
  signal?: AbortSignal,
  retry?: CheckpointDownloadRetry,
): Promise<T> {
  const parsed = new URL(url)
  assertBundleUrl(parsed)
  if (parsed.protocol === "file:") {
    signal?.throwIfAborted()
    const path = fileURLToPath(parsed)
    const info = await stat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CheckpointObjectMissing()
      throw error
    })
    return use({ path, bytes: info.size })
  }
  const target = trustedCheckpointUrl(parsed, allowed)
  const scratch = await mkdtemp(join(tmpdir(), "moyai-restore-"))
  const path = join(scratch, "workspace.tar.gz")
  try {
    await pipeline(await checkpointResponseBody(target, signal, retry), createWriteStream(path), { signal })
    return await use({ path, bytes: (await stat(path)).size })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
