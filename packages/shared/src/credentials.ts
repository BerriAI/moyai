import { z } from "zod"

export const CredentialTarget = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
export const CredentialService = z.object({ id: CredentialTarget, host: z.string(), method: z.string(), path: z.string() })
export type CredentialService = z.infer<typeof CredentialService>
export interface Credential {
  id: string
  name: string
  target: string
  /** Who else may use it. Null when only its owner can. */
  shared: "team" | "organization" | null
  /** Set for a credential kept for one session only. */
  expires: string | null
  manage: boolean
}
export const CredentialQuestion = z.object({
  target: CredentialTarget, resource: z.string().regex(/^\d{1,32}$/).optional(), reason: z.string().trim().min(1).max(300),
}).strict()
export type CredentialQuestion = z.infer<typeof CredentialQuestion>
export interface CredentialRequest extends CredentialQuestion {
  id: string
  run: string
}
export interface CredentialView {
  targets: CredentialService[]
  items: Credential[]
  attached: string[]
  request?: CredentialRequest
  /** The team an admin can share a saved credential with. */
  team: string | null
  /** Whether this person can share a saved credential with everyone in their organization. */
  organization: boolean
}
