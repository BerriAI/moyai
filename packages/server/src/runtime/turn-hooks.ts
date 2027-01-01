import type { HookRunner } from "@moyai/core"
import type { Run, SessionEvent } from "@moyai/shared"
import type { Store } from "../db/store.js"

/** A turn, as before("turn") and after("turn") hooks see it. */
export interface TurnPayload {
  sessionId: string
  runId: string
  /** Who started the turn, when a person did. */
  userId?: string
  /** Where the turn came from: "web", "slack", "automation", "system" and so on. */
  source: string
  /** What the agent is asked. A before hook may rewrite it; the transcript and after hooks keep what was queued. */
  prompt: string
  /** A before hook may add instructions for the agent on this turn. */
  instructions?: string[]
  /** Only after("turn") hooks get this: how the turn ended, and its final reply or why it stopped. */
  result?: { status: "completed" | "failed" | "interrupted"; text: string }
}

/** The hook runner the turn loop calls. Its "tool" payload is not defined yet (#2130). */
export type TurnHooks = HookRunner<{ turn: TurnPayload; tool: unknown }>

const turnPayload = (run: Run): TurnPayload => ({
  sessionId: run.sessionId, runId: run.id, ...(run.initiatorUserId && { userId: run.initiatorUserId }),
  source: run.initiatorSource ?? "system", prompt: run.prompt,
})

/** What the turn loop takes from the before("turn") hooks into the runner request. */
export interface TurnContribution {
  /** The run, carrying the rewritten prompt when a hook changed it. */
  run: Run
  instructions?: string
}

const blockedPrefix = "Turn blocked by "

// A request rebuilt for the same attempt (a workspace restore) reuses the hooks' answer.
const contributions = new WeakMap<Run, Promise<TurnContribution>>()

/**
 * Runs before("turn") hooks while the runner request is built, so every kind of turn passes through them.
 * Fails closed: a hook that throws or times out fails the turn.
 */
export function beforeTurn(hooks: TurnHooks | undefined, run: Run): TurnContribution | Promise<TurnContribution> {
  if (!hooks) return { run }
  let pending = contributions.get(run)
  if (!pending) contributions.set(run, pending = contribute(hooks, run))
  return pending
}

async function contribute(hooks: TurnHooks, run: Run): Promise<TurnContribution> {
  const blocked = (reason: string, hook?: string) => new Error(`${blockedPrefix}${hook ? `hook "${hook}"` : "its hooks"}: ${reason}`)
  const result = await hooks.runBefore("turn", turnPayload(run))
  if (result.blocked) {
    const { error, hook, reason } = result
    throw blocked(error instanceof Error && error.message ? error.message : reason === "timeout" ? "it timed out" : "it failed", hook)
  }
  const { prompt, instructions } = result.payload ?? {}
  if (typeof prompt !== "string" || !prompt.trim()) throw blocked("they left no prompt")
  return {
    run: prompt === run.prompt ? run : { ...run, prompt },
    instructions: instructions?.filter(Boolean).join("\n\n") || undefined,
  }
}

/**
 * Leaves what was written in turns a before hook blocked out of a later turn's model history or handoff. The
 * chat still shows it. Without this the blocked text would reach the agent with the next message that passes.
 */
export async function withoutBlockedTurns<T extends { events: Pick<SessionEvent, "kind" | "payload">[] }>(
  hooks: TurnHooks | undefined, store: Store, sessionId: string, transcript: T,
): Promise<T> {
  if (!hooks) return transcript
  const blocked = (await store.listRuns(sessionId)).filter(run => run.status === "failed" && run.error?.startsWith(blockedPrefix))
  if (!blocked.length) return transcript
  const prompts = new Set(blocked.map(run => run.prompt)), runs = new Set(blocked.map(run => run.id))
  return { ...transcript, events: transcript.events.filter(({ kind, payload }) => kind !== "user_message"
    || !(prompts.has(String(payload.text)) || runs.has(String(payload.sourceRunId)))) }
}

/**
 * Whether new text may join a running turn. A steered message skips the request build where before("turn") hooks
 * run, and the turn it would have been (its sender, its source) cannot be known here, so with hooks set it is
 * queued as a turn of its own. The same goes for another session's agent steering through the runner's ACP
 * endpoint: that text goes from sandbox to sandbox and never reaches the server.
 */
export const steeringAllowed = (hooks: TurnHooks | undefined) => !hooks

/** Runs after("turn") hooks once the turn's end is saved. Fails open: the turn's outcome never depends on them. */
export function afterTurn(hooks: TurnHooks | undefined, store: Store, run: Run, status: NonNullable<TurnPayload["result"]>["status"], text: string) {
  if (!hooks) return
  // A rolled-back finalization is retried, so hooks only see the one that commits. runAfter never rejects.
  store.afterCommit(() => void hooks.runAfter("turn", { ...turnPayload(run), result: { status, text } }))
}
