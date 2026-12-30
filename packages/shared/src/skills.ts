import { z } from "zod"

// The hub addresses skills by name. Keep the identity and revision the user
// chose, so a later upload under the same name cannot change a queued task.
export const SkillName = z.string().regex(/^[a-z0-9-]+$/)
export const SkillRefSchema = z.object({
  name: SkillName,
  id: z.string().min(1),
  version: z.string().nullable(),
  updatedAt: z.string().nullable(),
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type SkillRef = z.infer<typeof SkillRefSchema>
export const SkillSelection = z.array(SkillRefSchema).refine(
  skills => new Set(skills.map(skill => skill.name)).size === skills.length,
  "Select each skill once.",
)

// The prompt stays readable by every harness. Offsets retain exactly which
// names were picked so that plain text and pasted paths stay plain on replay.
const start = z.number().int().nonnegative()
export const MentionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("skill"), start, skill: SkillRefSchema }),
  z.object({ kind: z.literal("connector"), start, name: z.string().min(1) }),
])
export type Mention = z.infer<typeof MentionSchema>
export type MentionRef = { kind: "skill"; skill: SkillRef } | { kind: "connector"; name: string }
export function mentionText(ref: MentionRef) {
  return ref.kind === "skill" ? "/" + ref.skill.name : "@" + ref.name
}
export const Mentions = z.array(MentionSchema)

export interface Skill extends SkillRef {
  description: string
  visibility: "private" | "public"
  portable: boolean
  /** Set when this entry is the user's personal override: the hub name that stores it. */
  override?: string
}

export interface SkillPage {
  skills: Skill[]
  nextOffset: number | null
}

// The hub addresses skills by this slug, so the editor derives it from the
// draft title the same way on both sides and shows it before saving.
export function skillNameFromTitle(title: string): string {
  // Collapsing runs of non-alphanumerics first means at most one "-" can sit
  // at either end, so the trims only ever remove a single character (linear).
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").replace(/-$/, "").slice(0, 64).replace(/-$/, "")
}

export const SkillDraftSchema = z.object({
  title: z.string().trim().min(1).max(120).refine(title => skillNameFromTitle(title), "Give the skill a name."),
  description: z.string().trim().max(500).default(""),
  markdown: z.string().max(200_000).default(""),
  /** Save as the user's personal override of the skill that already has this name. */
  override: z.boolean().optional(),
})
export type SkillDraft = z.infer<typeof SkillDraftSchema>

// Hub write policy: admins publish immediately; other accounts create a
// submission that stays pending until an admin approves it.
export interface SkillPublication {
  skill: Skill | null
  pending: boolean
}

export interface SkillDetail {
  skill: Skill
  instructions: string
  files: string[]
}
