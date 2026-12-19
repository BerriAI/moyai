import { z } from "zod"

export const PolicyScopeTypeSchema = z.enum(["org", "team", "project"])
export type PolicyScopeType = z.infer<typeof PolicyScopeTypeSchema>

export const PolicyKindSchema = z.enum(["harness", "sandbox_image"])
export type PolicyKind = z.infer<typeof PolicyKindSchema>

export type AgentPolicy = {
  scopeType: PolicyScopeType
  /** Empty string for the org scope. */
  scopeId: string
  kind: PolicyKind
  subjectId: string
  allowed: boolean
}

/** One harness or sandbox image as a member sees it: usable, or locked with the scope that disabled it. */
export type AgentAvailability = {
  kind: PolicyKind
  id: string
  name: string
  allowed: boolean
  lockedBy: PolicyScopeType | null
}
