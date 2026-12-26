import { z } from "zod"

/** Admin settings for sessions that run on people's own computers. */
export const LocalSessionSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  /** Ask before every command, whatever the session chose. */
  requireApproval: z.boolean().default(false),
  /** Let agents use the apps on the computer. macOS still asks the person for permission. */
  computerUse: z.boolean().default(true),
}).strict()
export type LocalSessionSettings = z.infer<typeof LocalSessionSettingsSchema>

export const ComputerId = z.string().uuid()
/** A folder on the computer. Null means the person's home folder. */
export const ComputerFolder = z.string().min(1).max(1024).refine(path => !/\p{Cc}/u.test(path), "Invalid folder").nullable()

/** The first message the desktop app sends after connecting. */
export const ComputerHello = z.object({
  type: z.literal("hello"),
  computerId: ComputerId,
  name: z.string().trim().min(1).max(100),
  platform: z.string().min(1).max(20),
  version: z.string().min(1).max(40),
  /** Where runners on the computer reach Moyai. The app carries it back over the same connection. */
  callbackUrl: z.string().url().refine(url => /^http:\/\/127\.0\.0\.1:\d+$/.test(url), "Expected a loopback address"),
})
export type ComputerHello = z.infer<typeof ComputerHello>

/** Names the runner a stream is for. The app starts it when it is not running. */
export const LocalRunnerTarget = z.object({
  sandboxId: z.string().regex(/^local-[\w-]{1,80}$/),
  folder: ComputerFolder,
  accessKey: z.string().min(32),
})
export type LocalRunnerTarget = z.infer<typeof LocalRunnerTarget>
/** The stream target the app uses for a runner's calls back to Moyai. */
export const CALLBACK_TARGET = "callback"

export const ComputerCommand = z.discriminatedUnion("type", [
  /** The id Moyai knows this computer by. It differs for each account that signs in here. */
  z.object({ type: z.literal("ready"), computerId: ComputerId }),
  /** The session was deleted: stop its runner and remove the runner's own files. */
  z.object({ type: z.literal("release"), sandboxId: LocalRunnerTarget.shape.sandboxId }),
])
export type ComputerCommand = z.infer<typeof ComputerCommand>

/** The app's answer to a release, once the files are gone. Without it the server asks again after a reconnect. */
export const ComputerReleased = z.object({ type: z.literal("released"), sandboxId: LocalRunnerTarget.shape.sandboxId })
export type ComputerReleased = z.infer<typeof ComputerReleased>

/** WebSocket close codes that tell the app to stop retrying quickly. */
export const COMPUTER_CLOSE = { signedOut: 4401, disabled: 4403, replaced: 4409 } as const

export interface ComputerView {
  id: string
  name: string
  platform: string
  online: boolean
}
