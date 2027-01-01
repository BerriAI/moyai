import { DEFAULT_HOOK_TIMEOUT_MS } from "@moyai/core"
import type { Run, Session } from "@moyai/shared"
import type { TurnActor, WorkspaceTools } from "../workspace/tools.js"

/** The turn a credential hook is asked about. Built for every call: nothing is reused between calls. */
export interface CredentialRequest {
  session: Session
  run: Run
  /** Who the turn runs for, with the login it was queued under. */
  actor: TurnActor
  /** Where the turn's message came from, as the chat surface stored it. */
  source: unknown
}

export type WorkspaceGrant = NonNullable<Awaited<ReturnType<WorkspaceTools>>>

/** What a credential hook grants one turn. */
export interface CredentialGrant {
  /** Chat workspace access, such as the Slack token with its scope and origin flag. Built-in hooks only. */
  workspace?: WorkspaceGrant
  /**
   * Named secrets for this turn. The agent reads each as MOYAI_SECRET_<NAME>, and each value is redacted
   * the way a secret the person saved is. Names look like API_TOKEN; values are 8 to 8192 characters.
   * Redaction covers the turn the value was granted for: a value the agent saved to a file is not redacted
   * when a later turn reads it back, so grant values that stop working soon after the turn.
   */
  secrets?: Record<string, string>
}

export type CredentialHook = (request: CredentialRequest) => CredentialGrant | undefined | void | Promise<CredentialGrant | undefined | void>

export interface CredentialHookOptions {
  /**
   * Set only by the server's own code, never for a plugin. A built-in hook may grant workspace access, has no
   * deadline, and its errors reach the turn loop as thrown, so callers can still tell them apart by class.
   */
  builtIn?: boolean
  /** How long a hook that is not built in may take. Default 30 seconds. */
  timeoutMs?: number
}

export type CredentialHookFailure = "threw" | "timeout" | "invalid"

const failures = { threw: "it failed", timeout: "it timed out", invalid: "it returned a grant that cannot be used" }

/**
 * Why a hook that is not built in stopped a turn. It never carries the hook's own error or grant: either could
 * hold the credential, and this message becomes the failed run's text. The text does not start the way a turn
 * blocked by a before("turn") hook does, so the message stays in later history: the prompt was not refused.
 */
export class CredentialHookBlocked extends Error {
  constructor(readonly hook: string, readonly reason: CredentialHookFailure) {
    super(`Credential hook "${hook}" blocked this turn: ${failures[reason]}`)
    this.name = "CredentialHookBlocked"
  }
}

const hookName = /^[\w.:-]{1,64}$/
const secretName = /^[A-Z][A-Z0-9_]{0,63}$/
// Redaction replaces exact text, so a shorter value would blank unrelated output wherever it happens to appear.
const minSecretLength = 8
const maxSecretLength = 8192
// setTimeout fires at once for a longer delay, which would time every hook out.
const maxTimeoutMs = 2_147_483_647

type Entry = { name: string; hook: CredentialHook; builtIn: boolean; timeoutMs: number }
type Outcome = { grant: CredentialGrant | undefined } | { error: unknown }

/**
 * The hook point that attaches credentials to a turn. Unlike before("turn") hooks, these get the turn's actor,
 * run side by side and never see each other's grants, are asked again every time a request is built, and fail
 * closed: a hook that throws, times out or returns a grant that cannot be used stops the turn.
 */
export class CredentialHooks {
  private readonly entries: Entry[] = []
  /**
   * Whether a hook that is not built in was ever registered here. It stays true once the hook is removed: a turn
   * it granted a secret may still be running.
   */
  external = false

  /** Registers a hook under a name used in block messages. Returns a function that removes it. */
  register(name: string, hook: CredentialHook, options: CredentialHookOptions = {}): () => void {
    if (!hookName.test(name)) throw new TypeError("credential hook name must be 1 to 64 letters, digits, or . : _ -")
    if (this.entries.some(entry => entry.name === name)) throw new Error(`credential hook "${name}" is already registered`)
    const timeoutMs = options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > maxTimeoutMs) {
      throw new RangeError(`credential hook timeoutMs must be above 0 and at most ${maxTimeoutMs}`)
    }
    const entry: Entry = { name, hook, builtIn: options.builtIn === true, timeoutMs }
    this.entries.push(entry)
    if (!entry.builtIn) this.external = true
    return () => {
      const index = this.entries.indexOf(entry)
      if (index !== -1) this.entries.splice(index, 1)
    }
  }

  /**
   * Asks every hook for its grant. Every secret a hook returns is added to `redactions` before this returns or
   * throws, so a failure later in the same request is scrubbed of them.
   */
  async run(request: CredentialRequest, redactions: string[]): Promise<{ workspace?: WorkspaceGrant; secrets: Record<string, string> }> {
    const entries = [...this.entries]
    // Every hook is started before any deadline runs, so one hook's synchronous start is not charged to another.
    const begun = entries.map(entry => begin(entry, request))
    const outcomes = await Promise.all(entries.map((entry, index) => settle(entry, begun[index])))
    let workspace: WorkspaceGrant | undefined
    const secrets: Record<string, string> = {}
    // A built-in hook's own error is the one thrown, wherever it sits among the failures: callers tell it apart by class.
    let failure: { error: unknown; passed?: boolean } | undefined
    outcomes.forEach((outcome, index) => {
      const entry = entries[index]
      if ("error" in outcome) return void (entry.builtIn && !failure?.passed ? failure = { ...outcome, passed: true } : failure ??= outcome)
      if (outcome.grant === undefined) return
      const grant = usable(outcome.grant, entry.builtIn)
      if (!grant || grant.named.some(([name]) => Object.hasOwn(secrets, name)) || (grant.workspace && workspace)) {
        return void (failure ??= { error: new CredentialHookBlocked(entry.name, "invalid") })
      }
      if (grant.workspace) {
        workspace = grant.workspace
        if (workspace.slackToken) redactions.push(workspace.slackToken)
      }
      for (const [name, value] of grant.named) {
        secrets[name] = value
        redactions.push(value)
      }
    })
    if (failure) throw failure.error
    return { workspace, secrets }
  }
}

/** Reads a grant once and checks it. A grant whose own getters throw is as unusable as a malformed one. */
function usable(grant: CredentialGrant, builtIn: boolean): { workspace?: WorkspaceGrant; named: [string, string][] } | undefined {
  try {
    if (!plain(grant)) return
    if (Object.keys(grant).some(key => key !== "workspace" && key !== "secrets")) return
    const { workspace, secrets } = grant
    if (workspace !== undefined && (!builtIn || !workspace || typeof workspace !== "object")) return
    if (secrets !== undefined && !plain(secrets)) return
    const named = Object.entries(secrets ?? {})
    return named.every(([name, value]) => secretName.test(name) && typeof value === "string"
      && value.length >= minSecretLength && value.length <= maxSecretLength && !value.includes("\0")) ? { workspace, named } : undefined
  } catch {
    return
  }
}

/** A Map, a class instance or an array holds no secrets this code would find, so only a plain object is read. */
function plain(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

type Begun = { ran: Promise<CredentialGrant | undefined | void>; tookMs: number }

/** Calls the hook and times its synchronous start. A hook that is not built in gets a copy, so it cannot change the turn. */
function begin(entry: Entry, request: CredentialRequest): Begun {
  const startedAt = performance.now()
  // The async wrapper turns a synchronous throw into a rejection.
  const ran = (async () => entry.hook(entry.builtIn ? request : structuredClone(request)))()
  return { ran, tookMs: performance.now() - startedAt }
}

async function settle(entry: Entry, { ran, tookMs }: Begun): Promise<Outcome> {
  if (entry.builtIn) return ran.then(grant => ({ grant: grant ?? undefined }), error => ({ error }))
  const late = (): Outcome => ({ error: new CredentialHookBlocked(entry.name, "timeout") })
  const left = entry.timeoutMs - tookMs
  const startedAt = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<Outcome>(resolve => {
    timer = setTimeout(() => resolve(late()), Math.max(left, 0))
  })
  // A hook that blocks the event loop past its deadline keeps the timer from firing, so the deadline is
  // checked again when the hook returns or throws.
  const overdue = () => performance.now() - startedAt >= left
  try {
    return await Promise.race([
      ran.then((grant): Outcome => overdue() ? late() : { grant: grant ?? undefined },
        (): Outcome => overdue() ? late() : { error: new CredentialHookBlocked(entry.name, "threw") }),
      timedOut,
    ])
  } finally {
    clearTimeout(timer)
  }
}
