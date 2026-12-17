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

export const SkillScope = z.enum(["personal", "team", "org"])
export type SkillScope = z.infer<typeof SkillScope>

export const SkillPublishFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  executable: z.boolean().optional(),
})
export type SkillPublishFile = z.infer<typeof SkillPublishFileSchema>

export const SkillPublishInputSchema = z.object({
  name: SkillName,
  description: z.string().trim().min(1).max(1024),
  instructions: z.string().trim().min(1),
  scope: SkillScope.default("personal"),
  teamId: z.string().trim().min(1).optional(),
  version: z.string().trim().min(1).optional(),
  files: z.array(SkillPublishFileSchema).max(100).optional(),
  updateIfExists: z.boolean().optional(),
})
export type SkillPublishInput = z.infer<typeof SkillPublishInputSchema>

export interface SkillPublishResult {
  status: "published" | "pending_review"
  name: string
  scope: SkillScope
  visibility: "private" | "public"
  version: string | null
  submissionId?: string
  message?: string
}

export function buildSkillMarkdown(name: string, description: string, instructions: string): string {
  const trimmed = instructions.trim()
  if (/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(trimmed)) {
    return `${trimmed}\n`
  }
  const safeDescription = description.replace(/[\r\n]+/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  return `---\nname: ${name}\ndescription: "${safeDescription}"\n---\n\n${trimmed}\n`
}

export interface Skill extends SkillRef {
  description: string
  visibility: "private" | "public"
  scope?: SkillScope | null
  portable: boolean
}

export interface SkillPage {
  skills: Skill[]
  nextOffset: number | null
}

export interface SkillDetail {
  skill: Skill
  instructions: string
  files: string[]
}
