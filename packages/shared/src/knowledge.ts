import { z } from "zod"

export const KnowledgeScope = z.enum(["personal", "team", "org", "agent"])
export const KnowledgeSpace = z.object({
  scope: KnowledgeScope, scope_id: z.string().min(1), name: z.string(),
})
export const KnowledgeEntry = KnowledgeSpace.omit({ name: true }).extend({
  memory_id: z.string().uuid(), value: z.string(), updated_at: z.string(), can_edit: z.boolean(),
})
export const KnowledgePage = z.object({
  spaces: z.array(KnowledgeSpace), memories: z.array(KnowledgeEntry), total: z.number().int().nonnegative(),
})
/** Shared knowledge a person keeps out of the sessions they send messages in: all of their teams', or single entries. */
export const KnowledgeSkips = z.object({ team: z.boolean(), entries: z.array(z.string().uuid()) })
export type KnowledgeSkips = z.infer<typeof KnowledgeSkips>
export const KnowledgeSkip = z.union([
  z.object({ team: z.boolean() }).strict(),
  z.object({ entry: z.string().uuid(), skip: z.boolean() }).strict(),
])
export type KnowledgeSkip = z.infer<typeof KnowledgeSkip>
export type KnowledgeSpace = z.infer<typeof KnowledgeSpace>
export type KnowledgeEntry = z.infer<typeof KnowledgeEntry>
export type KnowledgePage = z.infer<typeof KnowledgePage>
export type KnowledgeResult = KnowledgePage | { setup: "upgrade" | "enable" }
