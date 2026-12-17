import assert from "node:assert/strict"
import { it } from "node:test"
import { KNOWLEDGE_LIMITS, type KnowledgeEntry, type StoredKnowledgeEntry } from "@moyai/shared"
import { MemoryStore } from "./db/store.js"
import { knowledgeKey, mergeKnowledge, readKnowledge, removeKnowledge, writeKnowledge } from "./knowledge.js"

const entry = (name: string, updatedAt: string, rest: Partial<KnowledgeEntry> = {}): KnowledgeEntry =>
  ({ name, description: "", content: `fact ${name}`, updatedAt, ...rest })
const stored = (name: string, updatedAt: string, sessionId: string): StoredKnowledgeEntry =>
  ({ ...entry(name, updatedAt), sessionId })

it("a snapshot replaces its own session's entries and same-named ones, keeping the rest", () => {
  const previous = [
    stored("tabs", "2026-01-01T00:00:00Z", "sess-1"),
    stored("deploy", "2026-01-02T00:00:00Z", "sess-2"),
    stored("tickets", "2026-01-03T00:00:00Z", "sess-3"),
  ]
  const merged = mergeKnowledge(previous, "sess-1", [
    entry("deploy", "2026-01-04T00:00:00Z", { description: "newer" }),
  ])
  // sess-1's "tabs" is gone (its sandbox no longer has it); sess-2's "deploy" is replaced by name.
  assert.deepEqual(merged.map(e => [e.name, e.sessionId]), [["deploy", "sess-1"], ["tickets", "sess-3"]])
  assert.equal(merged[0].description, "newer")
})

it("caps the stored entries at the per-user total, newest first", () => {
  const previous = Array.from({ length: KNOWLEDGE_LIMITS.total }, (_, i) =>
    stored(`old-${i}`, "2026-01-01T00:00:00Z", "sess-other"))
  const merged = mergeKnowledge(previous, "sess-1", [entry("new", "2026-02-01T00:00:00Z")])
  assert.equal(merged.length, KNOWLEDGE_LIMITS.total)
  assert.equal(merged[0].name, "new")
})

it("stores, lists per user, and removes entries", async () => {
  const store = new MemoryStore()
  await writeKnowledge(store, "user-1", "sess-1", [entry("tabs", "2026-01-01T00:00:00Z", { type: "user" })])
  await writeKnowledge(store, "user-2", "sess-9", [entry("other", "2026-01-01T00:00:00Z")])

  const mine = await readKnowledge(store, "user-1")
  assert.deepEqual(mine.map(e => [e.name, e.type, e.sessionId]), [["tabs", "user", "sess-1"]])

  assert.equal(await removeKnowledge(store, "user-1", "tabs"), true)
  assert.equal(await removeKnowledge(store, "user-1", "tabs"), false)
  assert.deepEqual(await readKnowledge(store, "user-1"), [])
  // An emptied list clears the setting instead of keeping an empty row.
  assert.equal(await store.getSetting(knowledgeKey("user-1")), null)
  assert.equal((await readKnowledge(store, "user-2")).length, 1)
})

it("drops a malformed or oversized snapshot whole", async () => {
  const store = new MemoryStore()
  await writeKnowledge(store, "user-1", "sess-1", [{ name: "", content: "x" }])
  await writeKnowledge(store, "user-1", "sess-1",
    Array.from({ length: KNOWLEDGE_LIMITS.entries + 1 }, (_, i) => entry(`e-${i}`, "2026-01-01T00:00:00Z")))
  assert.deepEqual(await readKnowledge(store, "user-1"), [])
})

it("tolerates garbage in the stored setting", async () => {
  const store = new MemoryStore()
  await store.putSetting(knowledgeKey("user-1"), { entries: [{ bogus: true }] })
  assert.deepEqual(await readKnowledge(store, "user-1"), [])
})

it("keeps redacted facts within bounds and clears only the session reporting an empty snapshot", async () => {
  const store = new MemoryStore()
  const time = "2026-01-01T00:00:00Z"
  await writeKnowledge(store, "user", "other", [entry("other", time)])
  await writeKnowledge(store, "user", "session", [
    entry("a/b", time, { content: "[REDACTED]" + "x".repeat(KNOWLEDGE_LIMITS.content - 4) }),
    entry("second", time),
  ])
  const saved = await readKnowledge(store, "user")
  assert.equal(saved.length, 3)
  assert.equal(saved.find(item => item.name === "a/b")?.content.length, KNOWLEDGE_LIMITS.content)
  await writeKnowledge(store, "user", "session", [])
  assert.deepEqual((await readKnowledge(store, "user")).map(item => item.name), ["other"])
})
