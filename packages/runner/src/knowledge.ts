import { constants } from "node:fs"
import { lstat, open, opendir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { KNOWLEDGE_LIMITS, type KnowledgeEntry } from "@moyai/shared"

/**
 * Claude Code keeps one remembered fact per markdown file under
 * `~/.claude/projects/<project>/memory/`, with a small frontmatter block:
 *
 *   ---
 *   name: short-kebab-case-slug
 *   description: one-line summary
 *   metadata:
 *     type: user | feedback | project | reference
 *   ---
 *
 *   The fact itself.
 *
 * `MEMORY.md` is the index the harness loads each session; it only repeats the
 * per-fact files, so the snapshot skips it.
 */
export function parseMemoryFile(raw: string): Pick<KnowledgeEntry, "description" | "content"> & { name?: string; type?: string } {
  const lines = raw.split("\n")
  let body = raw
  let name: string | undefined
  let description = ""
  let type: string | undefined
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---")
    if (end > 0) {
      let inMetadata = false
      for (const line of lines.slice(1, end)) {
        const matched = /^(\s*)([\w-]+):\s*(.*)$/.exec(line)
        if (!matched) continue
        const [, indent, key, value] = matched
        if (!indent) inMetadata = key === "metadata"
        if (!indent && key === "name") name = value.trim() || undefined
        else if (!indent && key === "description") description = value.trim()
        else if (indent && inMetadata && key === "type") type = value.trim() || undefined
      }
      body = lines.slice(end + 1).join("\n")
    }
  }
  return { name, description, type, content: body.trim() }
}

const clip = (text: string, max: number) => text.length > max ? text.slice(0, max - 1) + "…" : text

// Only publish complete scans. A missing memory directory is normal, but a
// failed read or an exhausted budget cannot establish that a fact was deleted.
async function directory(path: string) {
  const stats = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  if (!stats) return
  if (!stats.isDirectory()) throw new Error("Invalid memory directory")
  return opendir(path)
}

async function readMemory(path: string, file: string, buffer: Buffer): Promise<KnowledgeEntry | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) throw new Error("Invalid memory file")
    const size = Math.min(stats.size, buffer.length)
    const { bytesRead } = await handle.read(buffer, 0, size, 0)
    const after = await handle.stat()
    if (bytesRead !== size || stats.size !== after.size || stats.mtimeMs !== after.mtimeMs) {
      throw new Error("Memory changed during collection")
    }
    const parsed = parseMemoryFile(buffer.toString("utf8", 0, bytesRead))
    if (!parsed.content && !parsed.description) return
    return {
      name: clip(parsed.name ?? file.slice(0, -3), KNOWLEDGE_LIMITS.name),
      description: clip(parsed.description, KNOWLEDGE_LIMITS.description),
      ...(parsed.type ? { type: clip(parsed.type, KNOWLEDGE_LIMITS.type) } : {}),
      content: clip(parsed.content, KNOWLEDGE_LIMITS.content),
      updatedAt: stats.mtime.toISOString(),
    }
  } finally {
    await handle.close()
  }
}

/** Snapshot the newest facts across projects, keeping one entry per name. */
export async function collectKnowledge(home = process.env.HOME || homedir(), signal?: AbortSignal): Promise<KnowledgeEntry[]> {
  signal?.throwIfAborted()
  const projectsDir = join(home, ".claude", "projects")
  const projects = await directory(projectsDir)
  if (!projects) return []
  const buffer = Buffer.alloc(32 * 1024)
  const entries: KnowledgeEntry[] = []
  let remaining = 1024
  const check = () => {
    signal?.throwIfAborted()
    if (--remaining < 0) throw new Error("Memory scan limit reached")
  }
  for await (const project of projects) {
    check()
    if (!project.isDirectory()) continue
    const dir = join(projectsDir, project.name, "memory")
    const files = await directory(dir)
    if (!files) continue
    for await (const file of files) {
      check()
      if (!file.isFile() || !file.name.endsWith(".md") || file.name === "MEMORY.md") continue
      const entry = await readMemory(join(dir, file.name), file.name, buffer)
      if (entry) entries.push(entry)
    }
  }
  signal?.throwIfAborted()
  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const seen = new Set<string>()
  return entries.filter(entry => !seen.has(entry.name) && seen.add(entry.name)).slice(0, KNOWLEDGE_LIMITS.entries)
}
