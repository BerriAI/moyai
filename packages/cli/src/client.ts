import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { cookieExpiry, SIGN_IN_COOKIES, startSignIn } from "../../desktop/src/browser-sign-in"
import { StateFile } from "../../desktop/src/state"
import { hasOrigin, serverOrigin } from "../../desktop/src/urls"
import type { ReasoningEffort } from "../../shared/src/model-policy"
import type { SessionProfiles } from "../../shared/src/profiles"
import { resolveSessionPreference, type SessionPreference } from "../../shared/src/session-preference"
import type { Approval, Run, Session, SessionEvent } from "../../shared/src/sessions"

export type { Approval, Run, Session, SessionEvent }

interface SavedCookie { name: string; value: string; expires: number }
export interface CliState {
  origin?: string
  cookies?: SavedCookie[]
}
export interface Me { user: { id: string; email: string; name: string }; sessionPreference?: SessionPreference | null }
export interface SessionChoice { harnessId?: string; modelId?: string; reasoningEffort?: ReasoningEffort }
export interface SessionDetail { session: Session; events: SessionEvent[]; runs: Run[]; approvals: Approval[] }

/** What a new session starts with: the person's picks, then their saved default where it still fits those picks. */
export function newSessionChoice(picked: SessionChoice, preferred: SessionChoice = {}): SessionChoice {
  const harnessId = picked.harnessId ?? preferred.harnessId
  // A model saved for one harness may not suit another, so the server chooses for a different one.
  const modelId = picked.modelId ?? (harnessId === preferred.harnessId ? preferred.modelId : undefined)
  return { harnessId, modelId, reasoningEffort: modelId === preferred.modelId ? preferred.reasoningEffort : undefined }
}

/** The server no longer accepts this sign-in, or there is none. */
export class SignedOut extends Error {
  constructor() { super("You’re signed out. Run `moyai login`.") }
}

/** The server refused the request. Retrying won't change its answer. */
export class ServerError extends Error {}

export function statePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.MOYAI_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "moyai"), "cli.json")
}

export function openInBrowser(url: string): void {
  // Over SSH there is no browser to open. The URL is always printed.
  if (process.env.MOYAI_NO_BROWSER) return
  const [command, ...args] = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url]
  try { spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref() } catch { /* The URL is printed too. */ }
}

export class Client {
  private readonly file: StateFile<CliState>
  private readonly pinned: string | undefined

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.file = new StateFile<CliState>(statePath(env))
    this.pinned = serverOrigin(env.MOYAI_URL ?? "") ?? undefined
  }

  get origin(): string | undefined { return this.pinned ?? this.file.current.origin }
  get host(): string { return this.origin ? new URL(this.origin).host : "" }

  private get cookies(): SavedCookie[] {
    // A sign-in belongs to the server it was made on.
    if (this.origin !== this.file.current.origin) return []
    return (this.file.current.cookies ?? []).filter(cookie => cookie.expires > Date.now() / 1000)
  }

  /** Remembers a Moyai address, following a redirect to the deployment's main one. Returns what went wrong, or null. */
  async connect(address: string): Promise<string | null> {
    const next = serverOrigin(address)
    if (!next) return "Enter your Moyai address, for example moyai.example.com."
    const response = await fetch(`${next}/api/auth/config`, { signal: AbortSignal.timeout(10_000) }).catch(() => null)
    if (!response) return "Couldn’t reach that address. Check it and your connection."
    const config = await response.json().catch(() => null) as { mode?: unknown } | null
    const isMoyai = typeof config?.mode === "string"
    // Off this address, only Moyai itself or an access proxy's sign-in page can have answered.
    if (!isMoyai && hasOrigin(response.url, next)) return "That address isn’t a Moyai server."
    const origin = (isMoyai && serverOrigin(response.url)) || next
    if (origin !== this.file.current.origin) this.file.update({ origin, cookies: [] })
    return null
  }

  /** Signs in through the system browser, the way the desktop app does. False when the attempt times out. */
  async signIn(announce: (url: string) => void): Promise<boolean> {
    if (!this.origin) throw new SignedOut()
    const attempt = await startSignIn(this.origin)
    announce(attempt.url)
    openInBrowser(attempt.url)
    const cookies = await attempt.cookies
    if (!cookies) return false
    this.file.update({ origin: this.origin, cookies: cookies.map(({ name, value }) => ({ name, value, expires: cookieExpiry(name, value) })) })
    return true
  }

  signOut(): void { this.file.update({ cookies: [] }) }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.origin) throw new SignedOut()
    const cookies = this.cookies
    const response = await fetch(this.origin + path, {
      ...init, redirect: "manual",
      headers: { ...init.headers, ...(cookies.length && { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; ") }) },
    })
    // An access proxy redirects a signed-out request to its own sign-in page.
    if (response.status === 401 || (response.status >= 300 && response.status < 400)) throw new SignedOut()
    this.keepRenewals(response)
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: unknown } | null
      throw new ServerError(typeof body?.error === "string" ? body.error : `The server answered ${response.status}.`)
    }
    return response
  }

  /** The server can renew a session cookie on any response. */
  private keepRenewals(response: Response) {
    const renewed = response.headers.getSetCookie().flatMap(header => {
      const [pair] = header.split(";")
      const at = pair.indexOf("=")
      const name = pair.slice(0, at).trim(), value = pair.slice(at + 1).trim()
      return at > 0 && value && SIGN_IN_COOKIES.includes(name) ? [{ name, value, expires: cookieExpiry(name, value) }] : []
    })
    if (!renewed.length || this.origin !== this.file.current.origin) return
    const names = new Set(renewed.map(cookie => cookie.name))
    this.file.update({ cookies: [...(this.file.current.cookies ?? []).filter(cookie => !names.has(cookie.name)), ...renewed] })
  }

  async get<T>(path: string): Promise<T> { return await (await this.request(path)).json() as T }

  async post<T>(path: string, body: unknown = {}): Promise<T> {
    const response = await this.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    return await response.json() as T
  }

  me() { return this.get<Me>("/api/me") }
  async sessions() { return (await this.get<{ sessions: Session[] }>("/api/sessions")).sessions }
  session(id: string) { return this.get<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`) }
  async models() { return (await this.get<{ models: { id: string }[] }>("/api/models")).models.map(model => model.id) }
  async harnesses() { return (await this.get<{ harnesses: { id: string; name: string }[] }>("/api/harnesses")).harnesses }
  /** Moves a session to another harness. The server may answer with a new session linked to the old one. */
  async switchHarness(id: string, input: { harnessId: string; modelId?: string }) {
    return (await this.post<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}/switch-harness`, input)).session
  }
  /** The default saved in Settings > Session preferences. Undefined when there is none, or it is no longer available. */
  async sessionPreference(): Promise<SessionChoice | undefined> {
    const { sessionPreference: choice } = await this.me()
    if (!choice) return undefined
    const [{ harnesses, defaults }, { models }, profiles] = await Promise.all([
      this.get<{ harnesses: { id: string }[]; defaults: { harnessId: string; modelId: string } }>("/api/harnesses"),
      this.get<{ models: { id: string; isAutoRouter?: boolean }[] }>("/api/models"),
      choice.kind === "profile" ? this.get<{ profiles: SessionProfiles }>("/api/profiles").then(body => body.profiles) : undefined,
    ])
    return resolveSessionPreference(choice, defaults, id => harnesses.some(harness => harness.id === id), models, profiles)
  }
  /** Starts a session. The server applies only the workspace default, so the person's own is filled in here, as the web UI does. */
  async create({ prompt, ...picked }: { prompt: string; modelId?: string; harnessId?: string }) {
    const choice = picked.harnessId && picked.modelId ? picked : newSessionChoice(picked, await this.sessionPreference())
    return this.post<{ session: Session; run: Run | null }>("/api/sessions", { prompt, ...choice })
  }
  send(id: string, input: { content: string; modelId?: string }) {
    return this.post<{ run?: Run }>(`/api/sessions/${encodeURIComponent(id)}/messages`, input)
  }
  async rename(id: string, title: string) {
    await this.request(`/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) })
  }
  interrupt(id: string) { return this.post<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/interrupt`) }
  decide(approvalId: string, approved: boolean, always = false) {
    return this.post<unknown>(`/api/approvals/${encodeURIComponent(approvalId)}/decide`, { approved, always })
  }
  sessionUrl(id: string) { return `${this.origin}/sessions/${encodeURIComponent(id)}` }

  /** Every event after `afterSeq`, then live ones. Reconnects from the last event seen until aborted. */
  async *events(id: string, afterSeq: number, signal: AbortSignal): AsyncGenerator<SessionEvent> {
    let cursor = afterSeq
    while (!signal.aborted) {
      try {
        const response = await this.request(`/api/sessions/${encodeURIComponent(id)}/events?afterSeq=${cursor}`, { signal, headers: { accept: "text/event-stream" } })
        const decoder = new TextDecoder()
        let buffer = ""
        for await (const chunk of response.body!) {
          buffer += decoder.decode(chunk as Uint8Array, { stream: true })
          let end: number
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const data = buffer.slice(0, end).split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
            buffer = buffer.slice(end + 2)
            if (!data) continue
            const event = JSON.parse(data) as SessionEvent
            if (event.seq <= cursor) continue
            cursor = event.seq
            yield event
          }
        }
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof SignedOut || error instanceof ServerError) throw error
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1_000)
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }
  }
}
