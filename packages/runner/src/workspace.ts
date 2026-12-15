import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

const execFileAsync = promisify(execFile)

/**
 * Patterns excluded from durable workspace bundles so short-lived credentials
 * and secrets are never persisted to object storage (per Moyai v2 spec).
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
  ".codex/auth.json",
  ".codex/.tmp",
  ".netrc",
  ".npmrc",
  "node_modules",
]

export async function createWorkspaceBundle(
  workspaceDir: string,
  extraPaths: string[] = [],
): Promise<Buffer> {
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
    return await readFile(outPath)
  } finally {
    await rm(outPath, { force: true })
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
    headers: { "content-type": "application/gzip" },
    body: new Uint8Array(data),
  })
  if (!res.ok) {
    throw new Error(`Checkpoint upload failed (${res.status}): ${await res.text()}`)
  }
}

export async function downloadBundle(url: string, signal?: AbortSignal): Promise<Buffer> {
  const parsed = parseBundleUrl(url)
  if (parsed.protocol === "file:") {
    return await readFile(parsed.pathname, { signal })
  }
  const timeout = AbortSignal.timeout(90_000)
  const res = await fetch(parsed, { redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout })
  if (!res.ok) {
    throw new Error(`Checkpoint download failed (${res.status}): ${await res.text()}`)
  }
  return Buffer.from(await res.arrayBuffer())
}
