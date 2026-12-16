import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, normalize, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { parseSandboxPluginYaml, type SandboxPluginManifest } from "@moyai/shared"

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

export interface GitPluginLoaderOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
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

async function readBoundedText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return null
    if (info.size > maxBytes) {
      throw Object.assign(new Error(`File ${path} exceeds ${maxBytes} byte limit.`), { statusCode: 400 })
    }
    return await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export class GitPluginLoader {
  private readonly timeoutMs: number
  private readonly env: NodeJS.ProcessEnv

  constructor(options: GitPluginLoaderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CLONE_TIMEOUT_MS
    this.env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env }
  }

  async load(input: { repoUrl: string; gitRef?: string | null; subpath?: string | null }): Promise<LoadedGitSandboxPlugin> {
    const repoUrl = normalizeRepoUrl(input.repoUrl)
    const gitRef = input.gitRef?.trim() || null
    const subpath = normalizeSubpath(input.subpath)
    const dir = await mkdtemp(join(tmpdir(), "moyai-sandbox-plugin-"))
    try {
      await this.cloneRepo(repoUrl, gitRef, dir)
      const commitSha = await this.headCommit(dir)
      const pluginDir = safeChildPath(dir, subpath)
      const rawManifest = await readBoundedText(join(pluginDir, "sandbox.yaml"), MAX_MANIFEST_BYTES)
        ?? await readBoundedText(join(pluginDir, "sandbox.yml"), MAX_MANIFEST_BYTES)
      if (!rawManifest) {
        throw Object.assign(
          new Error(`No sandbox.yaml found in ${subpath ? `${repoUrl} (${subpath})` : repoUrl}.`),
          { statusCode: 400 },
        )
      }
      const manifest = parseSandboxPluginYaml(rawManifest)
      const dockerfile = await readBoundedText(join(pluginDir, "Dockerfile"), MAX_MANIFEST_BYTES)
      const readme = await readBoundedText(join(pluginDir, "README.md"), MAX_README_BYTES)
      return {
        repoUrl,
        gitRef,
        subpath,
        commitSha,
        manifest,
        hasDockerfile: dockerfile !== null,
        readme,
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async cloneRepo(repoUrl: string, gitRef: string | null, dir: string): Promise<void> {
    const args = ["clone", "--depth", "1", "--single-branch"]
    if (gitRef && !/^[0-9a-f]{40}$/i.test(gitRef)) {
      args.push("--branch", gitRef)
    }
    args.push(repoUrl, dir)
    try {
      await execFileAsync("git", args, { timeout: this.timeoutMs, env: this.env })
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message
      throw Object.assign(new Error(`Failed to fetch sandbox plugin repo: ${detail}`), { statusCode: 400 })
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
