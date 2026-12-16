import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { randomUUID } from "node:crypto"
import { injectRunnerTraceHeaders } from "./telemetry.js"

const execFileAsync = promisify(execFile)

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

const ambiguousNames = ["*credentials*", "*secret*"]
const gitPaths = [":(glob)**/.env.example", ...ambiguousNames.flatMap(name => [`:(glob)**/${name}`, `:(glob)**/${name}/**`])]
const pathOutput = { maxBuffer: 16 * 1024 * 1024 }

async function trackedWorkspacePaths(workspaceDir: string): Promise<string[]> {
  const root = await realpath(workspaceDir)
  const { stdout } = await execFileAsync("find", [
    ".", "-ignore_readdir_race",
    "-name", "node_modules", "-prune", "-o",
    "-path", "*/.codex/.tmp", "-prune", "-o",
    "-name", ".git", "-prune", "(", "-type", "d", "-o", "-type", "f", ")", "-print0",
  ], { ...pathOutput, cwd: root })

  const tracked = new Set<string>()
  for (const marker of stdout.split("\0").filter(Boolean)) {
    const cwd = join(root, dirname(marker))
    const { stdout: files } = await execFileAsync("git", ["ls-files", "-z", "--cached", "--", ...gitPaths], { ...pathOutput, cwd })
    for (const file of files.split("\0").filter(Boolean)) {
      const parts = file.split("/")
      if (parts.some((part, i) => part.startsWith(".env.") && (part !== ".env.example" || i !== parts.length - 1))) continue
      if (parts.some(part => !part || part === "." || part === ".." || part === ".git")) continue
      const path = join(cwd, file)
      try {
        if ((await lstat(path)).isFile() && await realpath(path) === path) {
          tracked.add(`./${relative(root, path)}`)
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      }
    }
  }
  return [...tracked]
}

export async function createWorkspaceBundle(
  workspaceDir: string,
  extraPaths: string[] = [],
): Promise<Buffer> {
  await mkdir(workspaceDir, { recursive: true })
  const scratch = await mkdtemp(join(tmpdir(), "moyai-checkpoint-"))
  const outPath = join(scratch, "workspace.tar.gz")
  // Codex refreshes its plugin cache in the background, even between turns.
  const excludeArgs = [...SECRET_EXCLUDE_PATTERNS, ".codex/.tmp"].flatMap((p) => ["--exclude", p])
  const targets = [".", ...extraPaths.filter((p) => p && !p.startsWith("/") && !p.includes(".."))]
  try {
    const tracked = await trackedWorkspacePaths(workspaceDir)
    const manifest = join(scratch, "tracked")
    await writeFile(manifest, tracked.map(path => `${path}\0`).join(""))
    await execFileAsync("tar", [
      "-czf",
      outPath,
      ...excludeArgs,
      "--ignore-failed-read",
      "-C",
      workspaceDir,
      // GNU tar applies exclusions to subsequent inputs; hard exclusions apply to both.
      "--no-recursion", "--null", "-T", manifest, "--recursion",
      ...[".env.*", ...ambiguousNames].flatMap(pattern => ["--exclude", pattern]),
      ...new Set(targets),
    ])
    return await readFile(outPath)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function extractWorkspaceBundle(
  workspaceDir: string,
  bundle: Buffer,
): Promise<void> {
  await mkdir(workspaceDir, { recursive: true })
  const inPath = join(tmpdir(), `moyai-restore-${randomUUID()}.tar.gz`)
  try {
    await writeFile(inPath, bundle)
    await execFileAsync("tar", ["-xzf", inPath, "-C", workspaceDir])
  } finally {
    await rm(inPath, { force: true })
  }
}

function parseBundleUrl(raw: string): URL {
  const parsed = new URL(raw)
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "file:") {
    throw new Error(`Unsupported checkpoint URL protocol: ${parsed.protocol}`)
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const host = parsed.hostname.toLowerCase()
    if (
      host === "169.254.169.254" ||
      host.startsWith("169.254.") ||
      host === "metadata.google.internal" ||
      host === "fd00:ec2::254"
    ) {
      throw new Error(`Disallowed checkpoint host: ${parsed.hostname}`)
    }
    const allowlist = process.env.MOYAI_ALLOWED_CHECKPOINT_HOSTS?.split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
    if (allowlist && allowlist.length > 0 && !allowlist.includes(host)) {
      throw new Error(`Checkpoint host '${parsed.hostname}' is not in MOYAI_ALLOWED_CHECKPOINT_HOSTS`)
    }
  }
  return parsed
}

export async function uploadBundle(url: string, data: Buffer): Promise<void> {
  const parsed = parseBundleUrl(url)
  if (parsed.protocol === "file:") {
    const filePath = parsed.pathname
    await mkdir(join(filePath, ".."), { recursive: true })
    await writeFile(filePath, data)
    return
  }
  const res = await fetch(parsed, {
    method: "PUT",
    redirect: "error",
    headers: injectRunnerTraceHeaders({ "content-type": "application/gzip" }),
    body: new Uint8Array(data),
  })
  if (!res.ok) {
    throw new Error(`Checkpoint upload failed (${res.status}): ${await res.text()}`)
  }
}

export async function downloadBundle(url: string): Promise<Buffer> {
  const parsed = parseBundleUrl(url)
  if (parsed.protocol === "file:") {
    return await readFile(parsed.pathname)
  }
  const res = await fetch(parsed, { redirect: "error" })
  if (!res.ok) {
    throw new Error(`Checkpoint download failed (${res.status}): ${await res.text()}`)
  }
  return Buffer.from(await res.arrayBuffer())
}
