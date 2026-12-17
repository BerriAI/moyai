import { z } from "zod"

export const CredentialUse = z.enum(["shell", "tool"])
export const CredentialAudience = z.enum(["user", "team", "organization"])
export const CredentialTarget = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
export const CredentialEnv = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/).refine(name =>
  !/^(PATH$|HOME$|SHELL$|ENV$|BASH_ENV$|IFS$|NODE_OPTIONS$|LD_|DYLD_|PYTHONPATH$|MOYAI_|OPENSANDBOX_)/.test(name))
export const CredentialService = z.object({
  id: CredentialTarget, use: CredentialUse, host: z.string(), method: z.string(), path: z.string().nullable(),
  operation: CredentialTarget, tools: z.array(z.string()), policy: z.string(), header: z.enum(["Authorization", "X-API-Key"]),
})
export type CredentialService = z.infer<typeof CredentialService>
export const CredentialDetails = z.object({
  id: z.string().uuid(), name: z.string(), target: CredentialTarget, use: CredentialUse,
  scope: CredentialAudience, temporary: z.boolean(), expires: z.string().nullable(), manage: z.boolean(),
  paused: z.boolean().default(false), version: z.number().int().positive(), policy: z.string(), env: CredentialEnv.nullish(),
})
export type Credential = z.infer<typeof CredentialDetails>
export const CredentialQuestion = z.object({
  target: CredentialTarget, use: CredentialUse.default("shell"), operation: CredentialTarget.optional(),
  resource: z.string().regex(/^\d{1,32}$/).optional(), env: CredentialEnv.optional(),
  reason: z.string().trim().min(1).max(300),
}).strict()
export type CredentialQuestion = z.infer<typeof CredentialQuestion>
export interface CredentialRequest extends CredentialQuestion {
  id: string
  run: string
  policy: string
  deadline: number
}
export interface CredentialView {
  gatewayId: string
  targets: CredentialService[]
  items: Credential[]
  attached: string[]
  request?: CredentialRequest
  team: string | null
  organization: string | null
  admin: boolean
}
