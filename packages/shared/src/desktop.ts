import { z } from "zod"

export type DesktopCommand =
  | { type: "new-session" }
  | { type: "search" }
  | { type: "session"; index: number }
  | { type: "open"; path: string }

/** `ok: false` without an error means the person said no. */
export type LocalSessionsResult = { ok: true; computerId: string } | { ok: false; error?: string }

/** What the desktop app exposes to the web UI as `window.moyaiDesktop`. Absent in a browser. */
export interface DesktopBridge {
  /** Node's `process.platform`, for example "darwin". */
  platform: string
  /** Opens the system browser to sign in. The app reloads itself once sign-in completes. */
  signIn(): Promise<void>
  notify(notification: { title: string; body: string; path: string }): void
  setBadge(count: number): void
  onCommand(listener: (command: DesktopCommand) => void): () => void
  /** Absent in versions of the app that cannot run sessions on the computer. */
  localSessions?: {
    /** Asks the person once, then connects this computer. Resolves when Moyai can use it. */
    enable(): Promise<LocalSessionsResult>
    /** Null when the person closed the picker. */
    chooseFolder(): Promise<string | null>
  }
}

export const DESKTOP_SIGN_IN_PATH = "/desktop/sign-in"
/** Cloudflare Access's session cookie. The app needs its own copy to reach a deployment behind Access. */
export const ACCESS_COOKIE = "CF_Authorization"

/** The app's one-time public key, the loopback port it listens on, and a value that ties the reply to this attempt. */
export const DesktopSignInRequest = z.object({
  key: z.string().regex(/^[\w-]{43}$/),
  port: z.coerce.number().int().min(1024).max(65535),
  state: z.string().regex(/^[\w-]{32,64}$/),
}).strict()
export type DesktopSignInRequest = z.infer<typeof DesktopSignInRequest>
