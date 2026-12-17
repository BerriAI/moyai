import { z } from "zod"
import {
  KNOWLEDGE_LIMITS,
  KnowledgeEntrySchema,
  StoredKnowledgeEntrySchema,
  type KnowledgeEntry,
  type StoredKnowledgeEntry,
} from "@moyai/shared"
import type { Store } from "./db/store.js"

/**
 * What a person's coding agents remember, snapshotted from each session's sandbox after a
 * completed turn and shown in Settings → Knowledge. Entries are keyed by name per user.
 */
export const knowledgeKey = (userId: string) => `knowledge:${userId}`

const StoredEntries = z.array(StoredKnowledgeEntrySchema)
// Stream redaction may expand a field after the runner clipped it.
const SnapshotEntry = z.preprocess(value => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const entry: Record<string, unknown> = { ...value }
  for (const key of ["name", "type", "description", "content"] as const) {
    const field = entry[key]
    if (typeof field === "string" && field.includes("[REDACTED]")) entry[key] = field.slice(0, KNOWLEDGE_LIMITS[key])
  }
  return entry
}, KnowledgeEntrySchema)
const SnapshotEntries = z.array(SnapshotEntry).max(KNOWLEDGE_LIMITS.entries)

type SettingsReader = Pick<Store, "getSetting">

export async function readKnowledge(store: SettingsReader, userId: string): Promise<StoredKnowledgeEntry[]> {
  const entries = (await store.getSetting(knowledgeKey(userId)))?.value.entries
  return StoredEntries.safeParse(entries).data ?? []
}

/**
 * Fold one session's snapshot into the stored entries: the snapshot replaces whatever
 * that session wrote before (so edits and deletions in its sandbox take effect) and any
 * same-named entry from another session. Entries other sessions hold stay. Newest first,
 * capped at the per-user total.
 */
export function mergeKnowledge(
  previous: readonly StoredKnowledgeEntry[],
  sessionId: string,
  entries: readonly KnowledgeEntry[],
): StoredKnowledgeEntry[] {
  const names = new Set(entries.map(entry => entry.name))
  const kept = previous.filter(entry => entry.sessionId !== sessionId && !names.has(entry.name))
  const merged = [...entries.map(entry => ({ ...entry, sessionId })), ...kept]
  merged.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return merged.slice(0, KNOWLEDGE_LIMITS.total)
}

/** Store a turn's snapshot. A malformed snapshot (version skew, oversized) is dropped whole. */
export async function writeKnowledge(store: Store, userId: string, sessionId: string, entries: unknown): Promise<void> {
  const snapshot = SnapshotEntries.safeParse(entries)
  if (!snapshot.success) return
  await store.withDirectoryLock(async tx => {
    const merged = mergeKnowledge(await readKnowledge(tx, userId), sessionId, snapshot.data)
    await tx.putSetting(knowledgeKey(userId), merged.length ? { entries: merged } : null)
  })
}

/** Remove one entry by name. The agent that saved it may save it again in a later turn. */
export async function removeKnowledge(store: Store, userId: string, name: string): Promise<boolean> {
  return store.withDirectoryLock(async tx => {
    const previous = await readKnowledge(tx, userId)
    const remaining = previous.filter(entry => entry.name !== name)
    if (remaining.length === previous.length) return false
    await tx.putSetting(knowledgeKey(userId), remaining.length ? { entries: remaining } : null)
    return true
  })
}
