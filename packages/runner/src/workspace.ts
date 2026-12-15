import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as WebReadableStream } from "node:stream/web"
import { injectRunnerTraceHeaders } from "./telemetry.js"

const execFileAsync = promisify(execFile)

/**
 * Patterns excluded from durable workspace bundles so short-lived credentials
 * and secrets are never persisted to object storage.
 */
export const SECRET_EXCLUDE_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*credentials*",
  "*secret*",
  ".git/credentials",
  ".netrc",
  ".npmrc",
  ".moyai/setup/*.log",
  ".moyai/harness/*/*.log",
  "node_modules",
]

export interface WorkspaceBundleFile {
  filePath: string
  bytes: number
  cleanup(): Promise<void>
}

export async function createWorkspaceBundleFile(
  workspaceDir: string,
  extraPaths: string[] = [],
): Promise<WorkspaceBundleFile> {
  await mkdir(workspaceDir, { recursive: true })
  const outPath = join(tmpdir(), `moyai-checkpoint-${randomUUID()}.tar.gz`)
  const excludeArgs = SECRET_EXCLUDE_PATTERNS.flatMap((p) => ["--exclude", p])
  const targets = [".", ...extraPaths.filter((p) => p && !p.startsWith("/") && !p.includes(".."))]
  try {
    await execFileAsync("tar", [
      "-czf",
      outPath,
      ...excludeArgs,
      "--ignore-failed-read",
      "-C",
      workspaceDir,
      ...new Set(targets),
    ])
    const info = await stat(outPath)
    return {
      filePath: outPath,
      bytes: info.size,
      cleanup: () => rm(outPath, { force: true }),
    }
  } catch (err) {
    await rm(outPath, { force: true })
    throw err
  }
}

export async function createWorkspaceBundle(
  workspaceDir: string,
  extraPaths: string[] = [],
): Promise<Buffer> {
  const bundle = await createWorkspaceBundleFile(workspaceDir, extraPaths)
  try {
    return await readFile(bundle.filePath)
  } finally {
    await bundle.cleanup()
  }
}

export async function extractWorkspaceBundleFile(
  workspaceDir: string,
  bundlePath: string,
): Promise<void> {
  await mkdir(workspaceDir, { recursive: true })
  await execFileAsync("tar", ["-xzf", bundlePath, "-C", workspaceDir])
}

export async function extractWorkspaceBundle(
  workspaceDir: string,
  bundle: Buffer,
): Promise<void> {
  await mkdir(workspaceDir, { recursive: true })
  const inPath = join(tmpdir(), `moyai-restore-${randomUUID()}.tar.gz`)
  try {
    await writeFile(inPath, bundle)
    await extractWorkspaceBundleFile(workspaceDir, inPath)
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

export async function uploadBundleFile(url: string, filePath: string, bytes?: number): Promise<void> {
  const parsed = parseBundleUrl(url)
  const size = bytes ?? (await stat(filePath)).size
  if (parsed.protocol === "file:") {
    const destPath = parsed.pathname
    await mkdir(join(destPath, ".."), { recursive: true })
    await pipeline(createReadStream(filePath), createWriteStream(destPath))
    return
  }
  const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream
  const init: RequestInit & { duplex: "half" } = {
    method: "PUT",
    redirect: "error",
    headers: {
      "content-type": "application/gzip",
      "content-length": String(size),
    },
    body: stream,
    duplex: "half",
  }
  const res = await fetch(parsed, init)
  if (!res.ok) {
    throw new Error(`Checkpoint upload failed (${res.status}): ${await res.text()}`)
  }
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
    headers: injectRunnerTraceHeaders({
      "content-type": "application/gzip",
      "content-length": String(data.length),
    }),
    body: new Uint8Array(data),
  })
  if (!res.ok) {
    throw new Error(`Checkpoint upload failed (${res.status}): ${await res.text()}`)
  }
}

export async function downloadBundleToFile(
  url: string,
  signal?: AbortSignal,
): Promise<WorkspaceBundleFile> {
  const parsed = parseBundleUrl(url)
  if (parsed.protocol === "file:") {
    const info = await stat(parsed.pathname)
    return {
      filePath: parsed.pathname,
      bytes: info.size,
      cleanup: async () => {},
    }
  }
  const res = await fetch(parsed, { redirect: "error", signal })
  if (!res.ok || !res.body) {
    throw new Error(`Checkpoint download failed (${res.status}): ${await res.text().catch(() => "")}`)
  }
  const outPath = join(tmpdir(), `moyai-download-${randomUUID()}.tar.gz`)
  try {
    const nodeStream = Readable.fromWeb(res.body as unknown as WebReadableStream)
    await pipeline(nodeStream, createWriteStream(outPath), { signal })
    const info = await stat(outPath)
    return {
      filePath: outPath,
      bytes: info.size,
      cleanup: () => rm(outPath, { force: true }),
    }
  } catch (err) {
    await rm(outPath, { force: true })
    throw err
  }
}

export async function downloadBundle(url: string): Promise<Buffer> {
  const bundle = await downloadBundleToFile(url)
  try {
    return await readFile(bundle.filePath)
  } finally {
    await bundle.cleanup()
  }
}
