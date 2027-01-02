import { execFile } from "node:child_process"
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import {
  parseMoyaiPluginYaml,
  parseSandboxPluginYaml,
  type MoyaiPluginManifest,
  type SandboxPluginManifest,
} from "@moyai/shared"

const execFileAsync = promisify(execFile)

const CLONE_TIMEOUT_MS = 30_000
const MAX_MANIFEST_BYTES = 128 * 1024
const MAX_README_BYTES = 256 * 1024

export interface LoadedGitSandboxPlugin {
  repoUrl: string
  gitRef: string | null
  subpath: string | null
  commitSha: string
  manifest: SandboxPluginManifest
  hasDockerfile: boolean
  readme: string | null
}

export interface LoadedGitMoyaiPlugin {
  repoUrl: string
  gitRef: string | null
  subpath: string | null
  commitSha: string
  manifest: MoyaiPluginManifest
  /** The kept checkout, and the plugin folder and entry module inside it. Null unless the caller asked to keep the checkout. */
  checkoutDir: string | null
  pluginDir: string | null
  entryPath: string | null
}

interface GitCheckout {
  repoUrl: string
  gitRef: string | null
  subpath: string | null
  commitSha: string
  rootReal: string
  /** The plugin folder with links resolved, or null when the subpath is not in the repository. */
  pluginDir: string | null
  where: string
}

export interface GitPluginLoaderOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  /** Folder the temporary checkouts are made in. Defaults to the system temp folder. */
  tempRoot?: string
}

function normalizeRepoUrl(raw: string): string {
  const trimmed = raw.trim()
  if (/^github:[^/\s]+\/[^/\s]+$/.test(trimmed)) {
    return `https://github.com/${trimmed.slice("github:".length)}.git`
  }
  if (/^https?:\/\/\S+$/.test(trimmed) || /^file:\/\/\S+$/.test(trimmed) || trimmed.startsWith("/")) {
    return trimmed
  }
  throw Object.assign(new Error("Unsupported Git repository URL. Use https://, http://, file://, or github:owner/repo."), {
    statusCode: 400,
  })
}

function trimSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start++
  while (end > start && value.charCodeAt(end - 1) === 47) end--
  return value.slice(start, end)
}

function normalizeSubpath(raw?: string | null): string | null {
  if (!raw?.trim()) return null
  const cleaned = trimSlashes(normalize(raw.trim()))
  if (!cleaned || cleaned === ".") return null
  if (cleaned === ".." || cleaned.startsWith(`..${sep}`) || cleaned.includes(`${sep}..${sep}`)) {
    throw Object.assign(new Error("Plugin subpath must stay inside the repository."), { statusCode: 400 })
  }
  return cleaned
}

function safeChildPath(root: string, subpath: string | null): string {
  const target = subpath ? resolve(root, subpath) : resolve(root)
  const rel = relative(resolve(root), target)
  if (rel.startsWith("..") || rel.includes(`${sep}..`)) {
    throw Object.assign(new Error("Plugin subpath escapes the repository root."), { statusCode: 400 })
  }
  return target
}

async function resolveInsideRoot(rootReal: string, targetPath: string): Promise<string | null> {
  let real: string
  try {
    real = await realpath(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
  const rel = relative(rootReal, real)
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw Object.assign(new Error("Plugin file escapes the repository root."), { statusCode: 400 })
  }
  return real
}

async function readBoundedText(rootReal: string, path: string, maxBytes: number): Promise<string | null> {
  const real = await resolveInsideRoot(rootReal, path)
  if (!real) return null
  try {
    const info = await stat(real)
    if (!info.isFile()) return null
    if (info.size > maxBytes) {
      throw Object.assign(new Error(`File ${path} exceeds ${maxBytes} byte limit.`), { statusCode: 400 })
    }
    return await readFile(real, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export class GitPluginLoader {
  private readonly timeoutMs: number
  private readonly env: NodeJS.ProcessEnv
  private readonly tempRoot: string

  constructor(options: GitPluginLoaderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CLONE_TIMEOUT_MS
    this.env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env }
    this.tempRoot = options.tempRoot ?? tmpdir()
  }

  async load(input: { repoUrl: string; gitRef?: string | null; subpath?: string | null }): Promise<LoadedGitSandboxPlugin> {
    return this.withCheckout(input, "sandbox plugin", false, async checkout => {
      const { repoUrl, gitRef, subpath, commitSha, rootReal, pluginDir, where } = checkout
      const rawManifest = pluginDir && (
        await readBoundedText(rootReal, join(pluginDir, "sandbox.yaml"), MAX_MANIFEST_BYTES)
        ?? await readBoundedText(rootReal, join(pluginDir, "sandbox.yml"), MAX_MANIFEST_BYTES)
      )
      if (!pluginDir || !rawManifest) {
        throw Object.assign(new Error(`No sandbox.yaml found in ${where}.`), { statusCode: 400 })
      }
      const manifest = parseSandboxPluginYaml(rawManifest)
      const dockerfile = await readBoundedText(rootReal, join(pluginDir, "Dockerfile"), MAX_MANIFEST_BYTES)
      const readme = await readBoundedText(rootReal, join(pluginDir, "README.md"), MAX_README_BYTES)
      return {
        repoUrl,
        gitRef,
        subpath,
        commitSha,
        manifest,
        hasDockerfile: dockerfile !== null,
        readme,
      }
    })
  }

  /**
   * Reads `moyai-plugin.yaml` from a Git repository. With `keep`, the checkout stays on disk so
   * the caller can import the entry module, and the caller removes `checkoutDir` when done.
   */
  async loadMoyaiPlugin(
    input: { repoUrl: string; gitRef?: string | null; subpath?: string | null },
    options: { keep?: boolean } = {},
  ): Promise<LoadedGitMoyaiPlugin> {
    const keep = options.keep === true
    return this.withCheckout(input, "plugin", keep, async checkout => {
      const { repoUrl, gitRef, subpath, commitSha, rootReal, pluginDir, where } = checkout
      const rawManifest = pluginDir && (
        await readBoundedText(rootReal, join(pluginDir, "moyai-plugin.yaml"), MAX_MANIFEST_BYTES)
        ?? await readBoundedText(rootReal, join(pluginDir, "moyai-plugin.yml"), MAX_MANIFEST_BYTES)
      )
      if (!pluginDir || !rawManifest) {
        throw Object.assign(new Error(`No moyai-plugin.yaml found in ${where}.`), { statusCode: 400 })
      }
      const manifest = parseMoyaiPluginYaml(rawManifest)
      const entryPath = await resolveInsideRoot(rootReal, join(pluginDir, manifest.entry))
      if (!entryPath || !(await stat(entryPath)).isFile()) {
        throw Object.assign(new Error(`Plugin entry ${manifest.entry} was not found in ${where}.`), { statusCode: 400 })
      }
      return {
        repoUrl,
        gitRef,
        subpath,
        commitSha,
        manifest,
        // Both paths have links resolved, so the entry is always textually inside the checkout.
        checkoutDir: keep ? rootReal : null,
        pluginDir: keep ? pluginDir : null,
        entryPath: keep ? entryPath : null,
      }
    })
  }

  private async withCheckout<T>(
    input: { repoUrl: string; gitRef?: string | null; subpath?: string | null },
    what: "sandbox plugin" | "plugin",
    keep: boolean,
    read: (checkout: GitCheckout) => Promise<T>,
  ): Promise<T> {
    const repoUrl = normalizeRepoUrl(input.repoUrl)
    const gitRef = input.gitRef?.trim() || null
    const subpath = normalizeSubpath(input.subpath)
    const dir = await mkdtemp(join(this.tempRoot, `moyai-${what.replace(" ", "-")}-`))
    let done = false
    try {
      await this.cloneRepo(repoUrl, gitRef, dir, what)
      const commitSha = await this.headCommit(dir)
      const rootReal = await realpath(dir)
      const pluginDir = await resolveInsideRoot(rootReal, safeChildPath(dir, subpath))
      const where = subpath ? `${repoUrl} (${subpath})` : repoUrl
      const result = await read({ repoUrl, gitRef, subpath, commitSha, rootReal, pluginDir, where })
      done = true
      return result
    } finally {
      if (!keep || !done) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async cloneRepo(repoUrl: string, gitRef: string | null, dir: string, what: string): Promise<void> {
    const args = ["clone", "--depth", "1", "--single-branch"]
    if (gitRef && !/^[0-9a-f]{40}$/i.test(gitRef)) {
      args.push("--branch", gitRef)
    }
    args.push(repoUrl, dir)
    try {
      await execFileAsync("git", args, { timeout: this.timeoutMs, env: this.env })
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message
      throw Object.assign(new Error(`Failed to fetch ${what} repo: ${detail}`), { statusCode: 400 })
    }
    if (gitRef && /^[0-9a-f]{40}$/i.test(gitRef)) {
      await execFileAsync("git", ["-C", dir, "fetch", "--depth", "1", "origin", gitRef], {
        timeout: this.timeoutMs,
        env: this.env,
      })
      await execFileAsync("git", ["-C", dir, "checkout", "FETCH_HEAD"], {
        timeout: this.timeoutMs,
        env: this.env,
      })
    }
  }

  private async headCommit(dir: string): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"], {
      timeout: this.timeoutMs,
      env: this.env,
    })
    return stdout.trim()
  }
}
