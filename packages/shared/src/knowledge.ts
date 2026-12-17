import { z } from "zod"

/**
 * Knowledge is the product name for the memory a coding agent keeps in its sandbox:
 * one small markdown file per remembered fact. The runner snapshots those files after
 * each completed turn and the server keeps the latest entries per user, so people can
 * see what their agents remember in Settings → Knowledge.
 */
export const KNOWLEDGE_LIMITS = {
  /** Entries one turn snapshot may carry. */
  entries: 64,
  /** Entries kept per user across sessions. */
  total: 400,
  name: 120,
  description: 500,
  type: 40,
  content: 4000,
} as const

export const KnowledgeEntrySchema = z.object({
  /** The memory's slug, unique within a snapshot (the memory file name without extension). */
  name: z.string().trim().min(1).max(KNOWLEDGE_LIMITS.name),
  /** The one-line summary the agent wrote for recall. */
  description: z.string().max(KNOWLEDGE_LIMITS.description),
  /** The harness's own category for the entry, e.g. user, feedback, project, reference. */
  type: z.string().trim().min(1).max(KNOWLEDGE_LIMITS.type).optional(),
  /** The remembered fact itself, clipped to the limit. */
  content: z.string().max(KNOWLEDGE_LIMITS.content),
  /** When the memory file last changed, ISO 8601. */
  updatedAt: z.string(),
})
export type KnowledgeEntry = z.infer<typeof KnowledgeEntrySchema>

/** A stored entry also remembers which session last wrote it. */
export const StoredKnowledgeEntrySchema = KnowledgeEntrySchema.extend({ sessionId: z.string() })
export type StoredKnowledgeEntry = z.infer<typeof StoredKnowledgeEntrySchema>
