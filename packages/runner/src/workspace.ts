import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { promisify } from "node:util"
import { constants, createReadStream, createWriteStream } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, normalize, relative } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { Agent } from "undici"
import type { Span } from "@opentelemetry/api"
import { CHECKPOINT_UPLOAD_TIMEOUT_MS } from "@moyai/shared"
import { injectRunnerTraceHeaders } from "./telemetry.js"
import { workspacePreparationState } from "./workspace-preparation.js"
import { agentIsolation, isolatedHarness, signalIsolatedHarness, workspaceGitExecutable } from "./agent-isolation.js"

const execFileAsync = promisify(execFile)
export class CheckpointArchiveDeadlineExceeded extends Error {
  constructor() {
    super("Workspace archive timed out")
    this.name = "TimeoutError"
  }
}

export class CheckpointTooLarge extends Error {
  constructor(bytes: number, maxBytes: number) {
    super(`The workspace archive is ${bytes} bytes, over the ${maxBytes} byte limit for this checkpoint`)
  }
}

type ArchiveStage = "native_state" | "find" | "git_ls_files" | "git_diff" | "tracked_discovery" | "tar"

class CheckpointDiagnostics {
  private readonly attributes: Record<string, number> = {}

  constructor(private readonly span: Span) {}

  add(stage: ArchiveStage, metric: "duration_ms" | "bytes" | "entries", value: number) {
    const key = `moyai.checkpoint.${stage}.${metric}`
    this.attributes[key] = (this.attributes[key] ?? 0) + value
  }

  async measure<T>(stage: ArchiveStage, run: () => Promise<T>): Promise<T> {
    const start = performance.now()
    try { return await run() }
    finally { this.add(stage, "duration_ms", performance.now() - start) }
  }

  countPaths(stage: ArchiveStage, paths: Buffer) {
    let entries = 0
    for (const byte of paths) if (byte === 0) entries++
    this.add(stage, "entries", entries)
    this.add(stage, "bytes", paths.length)
  }

  finish() {
    this.span.setAttributes(this.attributes)
  }
}
const agentHome = "/home/moyai-agent"
const nativeStateEntry = ".moyai-private-native-state-v1"
const disposableDeclaration = ".moyai/disposable-outputs.json"
const omissionsEntry = ".moyai-checkpoint-omissions-v1"
const disposableFileLimit = 16 * 1024
const disposableTools = {
  uv: { directory: ".venv", lock: "uv.lock", manifest: "pyproject.toml", command: "uv sync --frozen" },
  cargo: { directory: "target", lock: "Cargo.lock", manifest: "Cargo.toml", command: "cargo build --locked" },
} as const
type DisposableOutput = { tool: keyof typeof disposableTools; project: string }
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
 * and secrets are never persisted to object storage. Files tracked by Git are kept
 * so that a restored checkout stays clean.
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
const runtimeExcludes = [".codex/.tmp", ".moyai/memories", workspacePreparationState, `${workspacePreparationState}.*`]
const hardExcludes = [...SECRET_EXCLUDE_PATTERNS, ...CACHE_EXCLUDE_PATTERNS, ...runtimeExcludes]
const pathMatchers = (patterns: string[]) => patterns.map(pattern => new RegExp(
  "(?:^|/)" + pattern.split("*").map(text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "(?:/|$)",
))
const hardExcludeMatchers = pathMatchers(hardExcludes)
const runtimeExcludeMatchers = pathMatchers(runtimeExcludes)
// Every name the archive excludes, so that tracked files can be listed for it explicitly.
const gitPaths = [...hardExcludes, ".env.*", ...ambiguousNames].flatMap(name => [`:(glob)**/${name}`, `:(glob)**/${name}/**`])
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

function stopProcessGroup(pid: number | undefined) {
  if (!pid) return
  if (agentIsolation) return void signalIsolatedHarness(pid, "SIGKILL")
  try { process.kill(-pid, "SIGKILL") } catch { /* Already exited. */ }
}

function exited(child: ChildProcess) {
  let stderr = ""
  child.stderr!.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-64 * 1024) })
  return new Promise<void>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", code => code === 0 ? resolve()
      : reject(Object.assign(new Error(`Could not extract the workspace: ${stderr}`), { code, stderr })))
  })
}

async function findGitMarkers(workspaceDir: string, signal?: AbortSignal) {
  try {
    const { stdout } = await execFileAsync("find", [
      ".", "-ignore_readdir_race",
      "-name", "node_modules", "-prune", "-o",
      "-path", "*/.codex/.tmp", "-prune", "-o",
      "-name", ".git", "-prune", "(", "-type", "d", "-o", "-type", "f", "-o", "-type", "l", ")", "-print0",
    ], { ...pathOutput, cwd: workspaceDir, signal })
    return { markers: stdout, complete: true }
  } catch (error) {
    signal?.throwIfAborted()
    const { stdout } = error as { stdout?: Buffer }
    if (exitedNonzero(error) && Buffer.isBuffer(stdout)) return { markers: stdout, complete: false }
    throw error
  }
}

async function workspaceGit<T>(dir: Buffer, signal: AbortSignal | undefined,
  run: (git: (args: string[]) => Promise<{ stdout: Buffer }>) => Promise<T>): Promise<T> {
  const cwd = dir.toString("utf8")
  // execFile only accepts a UTF-8 cwd; use an open directory descriptor for raw names.
  const handle = dir.equals(Buffer.from(cwd)) ? undefined : await open(dir)
  const options = {
    ...pathOutput,
    cwd: handle ? `/proc/${process.pid}/fd/${handle.fd}` : cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
  }
  const config = [...(agentIsolation ? ["workspace-git"] : []), "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"]
  const git = async (args: string[]) => {
    signal?.throwIfAborted()
    if (!agentIsolation) return execFileAsync(workspaceGitExecutable, [...config, ...args], { ...options, signal })
    // execFile cannot signal the agent UID; start Git in its own group for the isolation helper.
    const command = execFileAsync("/usr/bin/setsid", [workspaceGitExecutable, ...config, ...args], options)
    const stop = () => stopIsolatedProcess(command.child.pid)
    signal?.addEventListener("abort", stop, { once: true })
    try {
      return await command
    } finally {
      signal?.removeEventListener("abort", stop)
      signal?.throwIfAborted()
    }
  }
  try {
    return await run(git)
  } finally {
    await handle?.close()
  }
}

async function indexedPaths(dir: Buffer, signal?: AbortSignal, diagnostics?: CheckpointDiagnostics): Promise<string[]> {
  return workspaceGit(dir, signal, async git => {
    const indexed = async (stage: "git_ls_files" | "git_diff", args: string[]) => {
      if (!diagnostics) return git(args)
      const result = await diagnostics.measure(stage, () => git(args))
      diagnostics.countPaths(stage, result.stdout)
      return result
    }
    try {
      let files: Buffer
      try {
        ({ stdout: files } = await indexed("git_ls_files", ["ls-files", "-z", "--cached", "--", ...gitPaths]))
      } catch (error) {
        signal?.throwIfAborted()
        if (exitedNonzero(error)) return []
        throw error
      }
      if (!files.length) return []
      const { stdout: unstagedAdds } = await indexed("git_diff", [
        "diff", "--name-only", "--diff-filter=A", "-z", "--ita-invisible-in-index",
        "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--", ...gitPaths,
      ])
      const intentToAdd = new Set(nullPaths(unstagedAdds))
      return [...nullPaths(files)].filter(file => !intentToAdd.has(file))
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    }
  })
}

async function trackedWorkspacePaths(workspaceDir: string, signal?: AbortSignal, diagnostics?: CheckpointDiagnostics) {
  signal?.throwIfAborted()
  const root = (await realpath(workspaceDir, { encoding: "buffer" })).toString("latin1")
  const tracked = new Set<string>()
  const find = () => findGitMarkers(workspaceDir, signal)
  const { markers, complete } = await (diagnostics ? diagnostics.measure("find", find) : find())
  diagnostics?.countPaths("find", markers)
  const repositories = [...nullPaths(markers)].map(marker => normalize(dirname(marker)))
  for (const repository of repositories) {
    signal?.throwIfAborted()
    const cwd = join(root, repository)
    if (hardExcludeMatchers.some(pattern => pattern.test(relative(root, cwd)))) continue
    let files: string[]
    try {
      files = await indexedPaths(Buffer.from(cwd, "latin1"), signal, diagnostics)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EACCES" && (error as NodeJS.ErrnoException).syscall === "open") continue
      throw error
    }
    for (const file of files) {
      signal?.throwIfAborted()
      const parts = file.split("/")
      if (parts.some(part => !part || part === "." || part === ".." || part === ".git")) continue
      const path = join(cwd, file)
      const target = relative(root, path)
      if (target === nativeStateEntry || runtimeExcludeMatchers.some(pattern => pattern.test(target))) continue
      const bytes = Buffer.from(path, "latin1")
      try {
        const info = await lstat(bytes)
        if (!info.isFile() && !info.isSymbolicLink()) continue
        // tar stores a symlink itself, so only its parent directory must not be reached through one.
        const resolved = info.isSymbolicLink() ? Buffer.from(dirname(path), "latin1") : bytes
        if (resolved.equals(await realpath(resolved, { encoding: "buffer" }))) {
          tracked.add(`./${target}`)
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") throw error
      }
    }
  }
  return { tracked: Buffer.from([...tracked].map(path => `${path}\0`).join(""), "latin1"), repositories, complete }
}

async function plainFile(path: string): Promise<string | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > disposableFileLimit) return
      const buffer = Buffer.alloc(disposableFileLimit + 1)
      const { bytesRead } = await file.read(buffer)
      if (bytesRead <= disposableFileLimit) return buffer.toString("utf8", 0, bytesRead)
    } finally {
      await file.close()
    }
  } catch {
    return undefined
  }
}

function disposableOutputs(content: string | undefined): DisposableOutput[] {
  if (!content) return []
  try {
    const value: unknown = JSON.parse(content)
    if (!value || typeof value !== "object" || Array.isArray(value)) return []
    const declaration = value as Record<string, unknown>
    if (Object.keys(declaration).some(key => !Object.hasOwn(disposableTools, key))) return []
    return (Object.keys(disposableTools) as DisposableOutput["tool"][]).flatMap(tool => {
      const projects = declaration[tool]
      if (!Array.isArray(projects) || projects.length > 64) return []
      return [...new Set(projects)].flatMap(project => typeof project === "string" &&
        (project === "." || project.split("/").every(part => /^(?!\.{1,2}$)[a-z\d_.-]+$/i.test(part) && part !== ".git"))
        ? [{ tool, project }] : [])
    })
  } catch {
    return []
  }
}

const outputPath = ({ tool, project }: DisposableOutput) => join(project, disposableTools[tool].directory)

async function isRegularFile(path: string) {
  return (await lstat(path).catch(() => undefined))?.isFile() ?? false
}

async function checkpointOmissions(workspaceDir: string, repositories: string[], signal?: AbortSignal) {
  const catalog = join(workspaceDir, ".moyai")
  if (!(await lstat(catalog).catch(() => undefined))?.isDirectory()) return []
  const outputs = disposableOutputs(await plainFile(join(workspaceDir, disposableDeclaration)))
  if (!outputs.length) return []
  const root = await realpath(workspaceDir)
  const omitted: DisposableOutput[] = []
  for (const output of outputs) {
    signal?.throwIfAborted()
    const directory = join(root, output.project)
    const path = outputPath(output)
    const target = join(root, path)
    if (await realpath(directory).catch(() => undefined) !== directory ||
      !(await lstat(target).catch(() => undefined))?.isDirectory()) continue
    const tool = disposableTools[output.tool]
    if (!await isRegularFile(join(directory, tool.lock)) || !await isRegularFile(join(directory, tool.manifest))) continue
    if (repositories.some(repo => repo === path || repo.startsWith(path + "/"))) continue
    let preserve = false
    for (const repo of repositories) {
      if (repo !== "." && !path.startsWith(repo + "/")) continue
      try {
        const cwd = Buffer.concat([Buffer.from(root + "/"), Buffer.from(repo, "latin1")])
        const spec = `:(top,literal)${relative(repo, path)}`
        const { stdout } = await workspaceGit(cwd, signal, git => git(["ls-files", "--cached", "-z", "--", spec]))
        if (stdout.length) { preserve = true; break }
      } catch {
        signal?.throwIfAborted()
        preserve = true
        break
      }
    }
    if (!preserve) omitted.push(output)
  }
  return omitted
}

function omissionsNotice(outputs: DisposableOutput[]) {
  return [
    "Workspace checkpoint omitted these declared regenerable outputs:",
    ...outputs.map(output => `- ${outputPath(output)}: run \`${disposableTools[output.tool].command}\` in \`${output.project}\`.`),
    `After restoring what you need, you can remove the checkpoint notice file \`${omissionsEntry}\`.`,
  ].join("\n")
}

function serializeOmissions(outputs: DisposableOutput[]) {
  return JSON.stringify({
    uv: outputs.filter(output => output.tool === "uv").map(output => output.project),
    cargo: outputs.filter(output => output.tool === "cargo").map(output => output.project),
  })
}

async function missingOmissions(workspaceDir: string, outputs: DisposableOutput[]) {
  const missing: DisposableOutput[] = []
  for (const output of outputs) {
    try {
      await lstat(join(workspaceDir, outputPath(output)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") missing.push(output)
    }
  }
  return missing
}

export async function checkpointOmissionsNotice(workspaceDir: string) {
  const outputs = disposableOutputs(await plainFile(join(workspaceDir, omissionsEntry)))
  const missing = await missingOmissions(workspaceDir, outputs)
  if (missing.length) return omissionsNotice(missing)
}

async function checkpointOmissionPlan(workspaceDir: string, omissions: DisposableOutput[]) {
  const path = join(workspaceDir, omissionsEntry)
  const previous = await plainFile(path)
  const prior = disposableOutputs(previous)
  const managed = prior.length > 0 && previous === serializeOmissions(prior)
  if (!managed && await lstat(path).then(() => true, error => error.code !== "ENOENT")) {
    return { omit: [], replaceNotice: false }
  }
  const missing = managed ? await missingOmissions(workspaceDir, prior) : []
  const next = [...missing, ...omissions]
  const notice = next.length ? serializeOmissions(next) : undefined
  if (notice && (Buffer.byteLength(notice) > disposableFileLimit || disposableOutputs(notice).length !== next.length)) {
    return { omit: [], replaceNotice: false }
  }
  return { omit: omissions, replaceNotice: managed, notice }
}

// GNU tar exits with status 1 when a file is modified while being archived; the archive
// then holds an unfaithful copy of that file, and --ignore-failed-read does not cover
// this outcome. The warning text is matched under LC_ALL=C (set on the invocation) so a
// localized tar message cannot hide the transient case.
const TAR_FILE_CHANGED_MESSAGE = ": file changed as we read it"
const BUNDLE_TAR_ATTEMPTS = 3
const BUNDLE_TAR_RETRY_DELAY_MS = 150

async function archiveToFile(args: string[], manifest: Buffer, path: string, signal?: AbortSignal, countEntries?: (count: number) => void) {
  signal?.throwIfAborted()
  const tar = isolatedHarness("tar", countEntries ? [...args, "--verbose", "--quoting-style=c"] : args)
  const child = spawn(tar.executable, tar.args, {
    detached: true,
    env: { PATH: process.env.PATH, LC_ALL: "C" },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stderr = ""
  let entries = 0
  const appendError = (text: string) => { stderr = (stderr + text).slice(-64 * 1024) }
  if (countEntries) {
    const listing = createInterface({ input: agentIsolation ? child.stderr : child.stdout })
    listing.on("line", line => {
      if (line.startsWith('"')) entries++
      else if (agentIsolation) appendError(line + "\n")
    })
  }
  if (!countEntries || !agentIsolation) child.stderr.setEncoding("utf8").on("data", appendError)
  child.stdin.on("error", () => {})
  child.stdin.end(manifest)
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", code => code === 0 ? resolve()
      : reject(Object.assign(new Error(agentIsolation ? "Could not archive the workspace" : stderr.trim()), { code, stderr })))
  })
  const stop = () => agentIsolation ? stopIsolatedProcess(child.pid) : stopProcessGroup(child.pid)
  signal?.addEventListener("abort", stop, { once: true })
  try {
    await Promise.all([exit, agentIsolation ? pipeline(child.stdout, createWriteStream(path, { mode: 0o600 }), { signal }) : undefined])
  } catch (error) {
    if (!signal?.aborted) stop()
    await exit.catch(() => {})
    signal?.throwIfAborted()
    throw error
  } finally {
    signal?.removeEventListener("abort", stop)
    countEntries?.(entries)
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
  return argsForCodec(checkpointCodec(prefix), toStdout)
}

function checkpointCodec(prefix: Buffer): "zstd" | "gzip" {
  return prefix.subarray(0, zstdMagic.length).equals(zstdMagic) ? "zstd" : "gzip"
}

function argsForCodec(codec: "zstd" | "gzip", toStdout = false) {
  const mode = toStdout ? "-xO" : "-x"
  return codec === "zstd"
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

async function sealNativeState(scratch: string, extraPaths: string[], key: string, signal?: AbortSignal, diagnostics?: CheckpointDiagnostics) {
  const targets = [...new Set(extraPaths.flatMap(path => nativeHomePaths[path] ?? []))]
  if (!targets.length) return false
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64url"), nonce)
  const archive = join(scratch, "native.tar")
  await archiveToFile([
    ...archiveArgs(), "-", "--ignore-failed-read",
    ...hardExcludes.concat(ambiguousNames, ".env.*", "auth.json", "*.lock").flatMap(p => ["--exclude", p]),
    "-C", agentHome, ...targets,
  ], Buffer.alloc(0), archive, signal, diagnostics && (entries => diagnostics.add("native_state", "entries", entries)))
  const sealed = join(scratch, nativeStateEntry)
  await writeFile(sealed, nonce, { mode: 0o640 })
  try {
    await pipeline(createReadStream(archive), cipher, createWriteStream(sealed, { flags: "a" }), { signal })
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  }
  const file = await open(sealed, "a")
  try { await file.write(cipher.getAuthTag()) }
  finally { await file.close() }
  await chmod(scratch, 0o750)
  await chmod(sealed, 0o640)
  if (diagnostics) diagnostics.add("native_state", "bytes", (await stat(sealed)).size)
  return true
}

export async function createWorkspaceBundle<T>(
  workspaceDir: string,
  extraPaths: string[],
  use: (bundle: WorkspaceBundle) => Promise<T>,
  archiveDeadline?: number,
  nativeStateKey?: string,
  signal?: AbortSignal,
  span?: Span,
): Promise<T> {
  let archiveSignal = signal
  let timer: NodeJS.Timeout | undefined
  if (archiveDeadline !== undefined) {
    const remainingMs = Math.ceil(archiveDeadline - performance.now())
    signal?.throwIfAborted()
    if (remainingMs <= 0) throw new CheckpointArchiveDeadlineExceeded()
    const deadline = new AbortController()
    timer = setTimeout(() => deadline.abort(new CheckpointArchiveDeadlineExceeded()), Math.min(remainingMs, 2 ** 31 - 1)).unref()
    archiveSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  }
  let scratch: string | undefined
  const diagnostics = span?.isRecording() ? new CheckpointDiagnostics(span) : undefined
  try {
    archiveSignal?.throwIfAborted()
    await mkdir(workspaceDir, { recursive: true })
    const directory = scratch = await mkdtemp(join(tmpdir(), "moyai-checkpoint-"))
    const outPath = join(directory, "workspace.tar.gz")
    // Codex refreshes its plugin cache in the background, even between turns.
    const excludeArgs = hardExcludes.flatMap((p) => ["--exclude", p])
    const targets = [".", ...extraPaths.filter((p) => p && !p.startsWith("/") && !p.includes(".."))]
    const nativeState = async () => agentIsolation && nativeStateKey
      ? sealNativeState(directory, extraPaths, nativeStateKey, archiveSignal, diagnostics) : false
    const hasNativeState = await (diagnostics ? diagnostics.measure("native_state", nativeState) : nativeState())
    const discover = () => trackedWorkspacePaths(workspaceDir, archiveSignal, diagnostics)
    const { tracked, repositories, complete } = await (diagnostics ? diagnostics.measure("tracked_discovery", discover) : discover())
    diagnostics?.countPaths("tracked_discovery", tracked)
    const omissions = complete ? await checkpointOmissions(workspaceDir, repositories, archiveSignal) : []
    const { omit, replaceNotice, notice } = await checkpointOmissionPlan(workspaceDir, omissions)
    if (notice) {
      await chmod(directory, 0o750)
      await writeFile(join(directory, omissionsEntry), notice, { mode: 0o640 })
    }
    const manifest = join(directory, "tracked")
    if (!agentIsolation) await writeFile(manifest, tracked)
    const tarArgs = [
      ...archiveArgs(),
      agentIsolation ? "-" : outPath,
      ...(hasNativeState ? ["-C", directory, nativeStateEntry] : []),
      ...(notice ? ["-C", directory, omissionsEntry] : []),
      "--ignore-failed-read",
      "-C",
      workspaceDir,
      ...(omit.length || replaceNotice ? ["--anchored",
        ...(replaceNotice ? ["--exclude", `./${omissionsEntry}`, "--exclude", omissionsEntry] : []),
        ...omit.flatMap(output => ["--exclude", `./${outputPath(output)}`, "--exclude", outputPath(output)]),
        "--no-anchored"] : []),
      // GNU tar applies exclusions to subsequent inputs, so the tracked files listed first are all kept.
      "--no-recursion", "--null", "-T", agentIsolation ? "-" : manifest, "--recursion",
      ...excludeArgs,
      "--exclude=./" + nativeStateEntry,
      ...[".env.*", ...ambiguousNames].flatMap(pattern => ["--exclude", pattern]),
      ...new Set(targets),
    ]
    for (let attempt = 1; ; attempt++) {
      const startedAt = performance.now()
      try {
        archiveSignal?.throwIfAborted()
        if (diagnostics) {
          try {
            await diagnostics.measure("tar", () => archiveToFile(tarArgs, tracked, outPath, archiveSignal,
              entries => diagnostics.add("tar", "entries", entries)))
          } finally {
            const info = await stat(outPath).catch(() => undefined)
            if (info) diagnostics.add("tar", "bytes", info.size)
          }
        } else if (agentIsolation) {
          await archiveToFile(tarArgs, tracked, outPath, archiveSignal)
        } else await execFileAsync("tar", tarArgs, { env: { ...process.env, LC_ALL: "C" }, signal: archiveSignal })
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
    clearTimeout(timer)
    return await use({ path: outPath, bytes })
  } finally {
    clearTimeout(timer)
    diagnostics?.finish()
    if (scratch) await rm(scratch, { recursive: true, force: true })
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

export async function extractWorkspaceBundle(
  workspaceDir: string,
  bundle: WorkspaceBundle,
  emptyWorkspace = false,
): Promise<void> {
  await mkdir(workspaceDir, { recursive: true })
  if (!agentIsolation) {
    await execFileAsync("tar", [...await fileExtractArgs(bundle.path), bundle.path, "-C", workspaceDir, "--exclude=" + nativeStateEntry])
    return
  }
  await extractAsAgent(workspaceDir, bundle.path, ["--exclude=" + nativeStateEntry, "--mode=g+rwX"],
    emptyWorkspace ? "--skip-old-files" : "--no-overwrite-dir")
}

async function extractAsAgent(destination: string, path: string, args: string[] = [], existing = "--no-overwrite-dir") {
  await extractTar(destination, createReadStream(path), ["--no-same-owner", "--no-same-permissions", existing, ...args])
}

async function extractTar(destination: string, source: Readable, args: string[], signal?: AbortSignal) {
  if (source.errored) throw source.errored
  let bytes = 0
  let codec: "zstd" | "gzip" = "gzip"
  let tarWriteWaitMs = 0
  let tarFinalizeMs = 0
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
    codec = checkpointCodec(prefix.subarray(0, length))
    // Given -I and a stdin archive, GNU tar feeds the decompressor in 512-byte writes.
    // --ignore-zeros makes tar read the record padding, so the decompressor never writes to a closed pipe.
    const env = { PATH: process.env.PATH }
    const decompress = isolatedHarness(codec, ["-dc"])
    const decompressor = spawn(decompress.executable, decompress.args, { detached: true, env, stdio: "pipe" })
    const tar = isolatedHarness("tar", ["-B", "-b", "512", "--ignore-zeros", "-xf", "-", "-C", destination, ...args])
    const extractor = spawn(tar.executable, tar.args, { detached: true, env, stdio: [decompressor.stdout, "ignore", "pipe"] })
    const exits = [exited(extractor), exited(decompressor)]
    extractor.once("close", () => decompressor.stdout.destroy())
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
    const stdin = decompressor.stdin
    const input = Readable.from(archive(), { objectMode: false, highWaterMark: 0 })
    let drainStarted: number | undefined
    let inputEnded: number | undefined
    input.on("pause", () => {
      if (stdin.writableNeedDrain) drainStarted ??= performance.now()
    })
    stdin.on("drain", () => {
      if (drainStarted === undefined) return
      tarWriteWaitMs += performance.now() - drainStarted
      drainStarted = undefined
    })
    input.once("end", () => { inputEnded = performance.now() })
    extractor.once("exit", () => {
      if (inputEnded !== undefined) tarFinalizeMs = performance.now() - inputEnded
    })
    const stop = () => {
      stopProcessGroup(decompressor.pid)
      stopProcessGroup(extractor.pid)
    }
    signal?.addEventListener("abort", stop, { once: true })
    try {
      await Promise.all([...exits, pipeline(input, stdin, { signal })])
    } catch (error) {
      stop()
      await Promise.allSettled(exits)
      signal?.throwIfAborted()
      throw error
    } finally {
      signal?.removeEventListener("abort", stop)
    }
  }, { signal })
  return { bytes, codec, tarWriteWaitMs, tarFinalizeMs }
}

type CheckpointReadTiming = {
  responseHeadersMs: number
  firstByteMs: number
  streamReadWaitMs: number
}

const noHttpTiming: CheckpointReadTiming = { responseHeadersMs: 0, firstByteMs: 0, streamReadWaitMs: 0 }

export async function extractWorkspaceStream(workspaceDir: string, source: Readable, nativeStateKey?: string, signal?: AbortSignal, timing = noHttpTiming) {
  const sealed = join(workspaceDir, nativeStateEntry)
  const args = agentIsolation ? ["--no-same-owner", "--no-same-permissions", "--skip-old-files", "--mode=g+rwX"] : []
  if (!nativeStateKey) args.push("--exclude=" + nativeStateEntry)
  try {
    const started = performance.now()
    const extraction = await extractTar(workspaceDir, source, args, signal)
    const extractMs = performance.now() - started
    const result = { ...extraction, ...timing, extractMs }
    if (!nativeStateKey) return { ...result, nativeMs: 0, nativeRestored: false }
    const nativeStarted = performance.now()
    signal?.throwIfAborted()
    const info = await lstat(sealed).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    })
    if (info && !info.isFile()) throw new Error("Checkpoint native state is not a regular file.")
    const nativeRestored = info ? await restoreSealedNativeState(sealed, nativeStateKey) : false
    return { ...result, nativeMs: performance.now() - nativeStarted, nativeRestored }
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
    const started = performance.now()
    try {
      res = await fetch(target, { redirect: "error", signal })
    } catch (error) {
      if (attempt >= retry.attempts || !retryableNetworkError(error)) throw error
      await backoff()
      continue
    }
    if (res.ok && res.body) return { body: res.body, started, responseHeadersMs: performance.now() - started }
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
  use: (body: Readable, timing?: CheckpointReadTiming) => Promise<T>,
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
  const timing: CheckpointReadTiming = { ...noHttpTiming, responseHeadersMs: response.responseHeadersMs }
  const reader = response.body.getReader()
  let firstByte = true
  const measured = new ReadableStream<Uint8Array>({
    start(controller) {
      void reader.closed.catch(error => controller.error(error))
    },
    async pull(controller) {
      const started = performance.now()
      const chunk = await reader.read()
      const arrived = performance.now()
      timing.streamReadWaitMs += arrived - started
      if (chunk.done) {
        controller.close()
        return
      }
      if (firstByte && chunk.value.byteLength > 0) {
        firstByte = false
        timing.firstByteMs = arrived - response.started
      }
      controller.enqueue(chunk.value)
    },
    cancel: reason => reader.cancel(reason),
  })
  return useBundleStream(Readable.fromWeb(measured), body => use(body, timing))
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
    await pipeline((await checkpointResponseBody(target, signal, retry)).body, createWriteStream(path), { signal })
    return await use({ path, bytes: (await stat(path)).size })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
