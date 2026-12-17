import { readdir, readFile, stat } from "node:fs/promises"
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

async function memoryEntries(memoryDir: string): Promise<KnowledgeEntry[]> {
  const files = await readdir(memoryDir).catch(() => [])
  const entries: KnowledgeEntry[] = []
  for (const file of files) {
    if (!file.endsWith(".md") || file === "MEMORY.md") continue
    const path = join(memoryDir, file)
    try {
      const [raw, stats] = await Promise.all([readFile(path, "utf8"), stat(path)])
      const parsed = parseMemoryFile(raw)
      if (!parsed.content && !parsed.description) continue
      entries.push({
        name: clip(parsed.name ?? file.slice(0, -3), KNOWLEDGE_LIMITS.name),
        description: clip(parsed.description, KNOWLEDGE_LIMITS.description),
        ...(parsed.type ? { type: clip(parsed.type, KNOWLEDGE_LIMITS.type) } : {}),
        content: clip(parsed.content, KNOWLEDGE_LIMITS.content),
        updatedAt: stats.mtime.toISOString(),
      })
    } catch {
      // A file deleted or rewritten mid-scan just misses this snapshot.
    }
  }
  return entries
}

/**
 * Snapshot every memory file the harness keeps in this sandbox, newest first.
 * Duplicate names across projects keep only the newest, so a snapshot never
 * carries two entries the server would treat as one.
 */
export async function collectKnowledge(home = process.env.HOME || homedir()): Promise<KnowledgeEntry[]> {
  const projectsDir = join(home, ".claude", "projects")
  const projects = await readdir(projectsDir).catch(() => [])
  const entries = (await Promise.all(
    projects.map(project => memoryEntries(join(projectsDir, project, "memory"))),
  )).flat()
  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const seen = new Set<string>()
  return entries.filter(entry => !seen.has(entry.name) && seen.add(entry.name)).slice(0, KNOWLEDGE_LIMITS.entries)
}
