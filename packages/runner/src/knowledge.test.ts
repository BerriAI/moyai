import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { KNOWLEDGE_LIMITS } from "@moyai/shared"
import { collectKnowledge, parseMemoryFile } from "./knowledge.js"

const memory = (home: string, project = "-workspace") => join(home, ".claude", "projects", project, "memory")

async function home(): Promise<string> {
  return mkdtemp(join(tmpdir(), "knowledge-"))
}

it("parses a memory file's frontmatter and body", () => {
  const parsed = parseMemoryFile([
    "---",
    "name: prefers-tabs",
    "description: The user prefers tabs over spaces",
    "metadata:",
    "  type: user",
    "---",
    "",
    "Tabs, not spaces. **Why:** they said so.",
  ].join("\n"))
  assert.deepEqual(parsed, {
    name: "prefers-tabs",
    description: "The user prefers tabs over spaces",
    type: "user",
    content: "Tabs, not spaces. **Why:** they said so.",
  })
})

it("keeps a file without frontmatter as plain content", () => {
  const parsed = parseMemoryFile("Just a fact.\n")
  assert.deepEqual(parsed, { name: undefined, description: "", type: undefined, content: "Just a fact." })
})

it("a type outside metadata does not count", () => {
  const parsed = parseMemoryFile("---\ntype: user\nname: x\n---\nBody")
  assert.equal(parsed.type, undefined)
  assert.equal(parsed.name, "x")
})

it("snapshots memory files across projects, skipping the index and empty files", async () => {
  const root = await home()
  const dir = memory(root)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "MEMORY.md"), "- [Prefers tabs](prefers-tabs.md)")
  await writeFile(join(dir, "empty.md"), "---\nname: empty\n---\n\n")
  await writeFile(join(dir, "prefers-tabs.md"),
    "---\nname: prefers-tabs\ndescription: Tabs over spaces\nmetadata:\n  type: user\n---\n\nTabs.")
  const other = memory(root, "-repo")
  await mkdir(other, { recursive: true })
  await writeFile(join(other, "unnamed.md"), "No frontmatter, still remembered.")
  await utimes(join(other, "unnamed.md"), new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"))
  await utimes(join(dir, "prefers-tabs.md"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"))

  const entries = await collectKnowledge(root)
  assert.deepEqual(entries, [
    { name: "unnamed", description: "", content: "No frontmatter, still remembered.", updatedAt: "2026-01-02T00:00:00.000Z" },
    { name: "prefers-tabs", description: "Tabs over spaces", type: "user", content: "Tabs.", updatedAt: "2026-01-01T00:00:00.000Z" },
  ])
})

it("keeps only the newest of duplicate names and clips long content", async () => {
  const root = await home()
  const a = memory(root, "a")
  const b = memory(root, "b")
  await mkdir(a, { recursive: true })
  await mkdir(b, { recursive: true })
  await writeFile(join(a, "fact.md"), "Old")
  await writeFile(join(b, "fact.md"), "x".repeat(KNOWLEDGE_LIMITS.content + 10))
  await utimes(join(a, "fact.md"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"))
  await utimes(join(b, "fact.md"), new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"))

  const entries = await collectKnowledge(root)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].updatedAt, "2026-01-02T00:00:00.000Z")
  assert.equal(entries[0].content.length, KNOWLEDGE_LIMITS.content)
  assert.ok(entries[0].content.endsWith("…"))
})

it("a sandbox without memory yields an empty snapshot", async () => {
  assert.deepEqual(await collectKnowledge(await home()), [])
})

it("distinguishes an empty scan from cancellation and failed directory reads", async () => {
  const root = await home()
  const dir = memory(root)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "fact.md"), "x".repeat(1_000_000))
  assert.equal((await collectKnowledge(root))[0].content.length, KNOWLEDGE_LIMITS.content)
  await assert.rejects(collectKnowledge(root, AbortSignal.abort()), { name: "AbortError" })
  await rm(join(dir, "fact.md"))
  await symlink(join(dir, "MEMORY.md"), join(dir, "ignored.md"))
  assert.deepEqual(await collectKnowledge(root), [])
  await rm(dir, { recursive: true })
  await writeFile(dir, "unreadable directory")
  await assert.rejects(collectKnowledge(root), /Invalid memory directory/)
})
