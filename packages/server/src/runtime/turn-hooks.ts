import type { HookRunner } from "@moyai/core"
import type { Run } from "@moyai/shared"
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
  const blocked = (reason: string, hook?: string) => new Error(`Turn blocked by ${hook ? `hook "${hook}"` : "its hooks"}: ${reason}`)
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
 * Whether before("turn") hooks let this text join a running turn as it is. A steered message skips the request
 * build, so one that a hook blocks or changes is queued as a turn of its own, where the hooks apply in full.
 */
export async function steerable(
  hooks: TurnHooks | undefined, run: Run, followup: { prompt: string; source: string; userId: string },
): Promise<boolean> {
  if (!hooks) return true
  const { prompt } = followup
  // The hooks judge the follow-up as the turn it would be if queued: its own sender and source, not the running turn's.
  const result = await hooks.runBefore("turn", { ...turnPayload(run), ...followup })
  return !result.blocked && result.payload?.prompt === prompt && !result.payload.instructions?.some(Boolean)
}

/**
 * Whether another session's agent may steer this turn through the runner's ACP endpoint. That message goes from
 * sandbox to sandbox and never reaches the server, so no before("turn") hook can see it. With hooks set it is off.
 */
export const peerSteeringAllowed = (hooks: TurnHooks | undefined) => !hooks

/** Runs after("turn") hooks once the turn's end is saved. Fails open: the turn's outcome never depends on them. */
export function afterTurn(hooks: TurnHooks | undefined, store: Store, run: Run, status: NonNullable<TurnPayload["result"]>["status"], text: string) {
  if (!hooks) return
  // A rolled-back finalization is retried, so hooks only see the one that commits. runAfter never rejects.
  store.afterCommit(() => void hooks.runAfter("turn", { ...turnPayload(run), result: { status, text } }))
}
