import { z } from "zod"

export const KnowledgeScope = z.enum(["personal", "team", "org"])
export type KnowledgeScope = z.infer<typeof KnowledgeScope>
export const KnowledgeContent = z.string().trim().min(1).max(2000)
export interface KnowledgeEntry {
  id: string
  scope: KnowledgeScope
  name: string
  content: string
  updatedAt: string
  canEdit: boolean
}
