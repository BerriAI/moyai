import { z } from "zod"

export const ComputerActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("open") }),
  z.object({ action: z.literal("permissions") }),
  z.object({ action: z.literal("paste"), clientId: z.string().uuid(), text: z.string().min(1).max(20000) }),
  z.object({ action: z.literal("release"), clientId: z.string().uuid() }),
  z.object({ action: z.literal("confirm"), requestId: z.string().uuid(), clientId: z.string().uuid() }),
  z.object({ action: z.literal("cancel"), requestId: z.string().uuid(), clientId: z.string().uuid() }),
  z.object({ action: z.literal("screenshot") }),
  z.object({ action: z.literal("record") }),
  z.object({ action: z.literal("stop") }),
])
export type ComputerAction = z.infer<typeof ComputerActionSchema>

export interface ComputerMedia {
  id: string
  kind: "screenshot" | "recording"
  createdAt: string
}

export interface ComputerState {
  /** Local computer use operates this Mac directly, without a streamed sandbox desktop. */
  local?: { platform: "macos"; permissions: "unknown" | "required" | "granted"; message?: string }
  subscriptions?: boolean
  available: boolean
  running: boolean
  controlled: boolean
  recording: boolean
  recordingError?: string
  request: { id: string; reason: string; signIn: boolean } | null
  media: ComputerMedia[]
}

export const ComputerStreamSchema = z.object({
  clientId: z.string().uuid(),
  mode: z.enum(["view", "control", "claude", "codex"]),
  epoch: z.coerce.number().int().positive(),
})
