import { z } from "zod"

export const CredentialUse = z.enum(["shell", "tool"])
export const CredentialAudience = z.enum(["user", "team", "organization"])
export const CredentialTarget = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
export const CredentialDetails = z.object({
  id: z.string().uuid(), name: z.string(), target: CredentialTarget, use: CredentialUse,
  scope: CredentialAudience, temporary: z.boolean(), expires: z.string().nullable(), manage: z.boolean(),
})
export type Credential = z.infer<typeof CredentialDetails>
export interface CredentialRequest {
  id: string
  run: string
  reason: string
  use: Credential["use"]
  target: string
  deadline: number
}
export interface CredentialView {
  items: Credential[]
  attached: string[]
  request?: CredentialRequest
  team: string | null
  organization: string | null
  admin: boolean
}
