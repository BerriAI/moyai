import { z } from "zod"

export const profileLimit = 10
export const profileNamePattern = /^[a-z0-9][a-z0-9_-]{0,23}$/
export const profileHarnessPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i
export const profileModelPattern = /^[^\s<>`]{1,512}$/

export const SessionProfileSchema = z.object({
  harnessId: z.string().regex(profileHarnessPattern),
  modelId: z.string().regex(profileModelPattern),
}).strict()

export type SessionProfile = z.infer<typeof SessionProfileSchema>
export type SessionProfiles = Record<string, SessionProfile>
