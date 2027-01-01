import type { HookRunner } from "@moyai/core"
import type { Run } from "@moyai/shared"
import { afterCommit, type Store } from "../db/store.js"

/** A turn, as before("turn") and after("turn") hooks see it. */
export interface TurnPayload {
  sessionId: string
  runId: string
  /** Who started the turn, when a person did. */
  userId?: string
  /** Where the turn came from: "web", "slack", "automation", "system" and so on. */
  source: string
  /** What the agent was asked, as it was queued. */
  prompt: string
  /** Only after("turn") hooks get this: how the turn ended, and its final reply or why it stopped. */
  result?: { status: "completed" | "failed" | "interrupted"; text: string }
}

/** The hook runner the turn loop calls. Its "tool" payload is not defined yet (#2130). */
export type TurnHooks = HookRunner<{ turn: TurnPayload; tool: unknown }>

const turnPayload = (run: Run): TurnPayload => ({
  sessionId: run.sessionId, runId: run.id, ...(run.initiatorUserId && { userId: run.initiatorUserId }),
  source: run.initiatorSource ?? "system", prompt: run.prompt,
})

/** Runs after("turn") hooks once the turn's end is saved. Fails open: the turn's outcome never depends on them. */
export function afterTurn(hooks: TurnHooks | undefined, store: Store, run: Run, status: NonNullable<TurnPayload["result"]>["status"], text: string) {
  if (!hooks) return
  // A rolled-back finalization is retried, so hooks only see the one that commits. runAfter never rejects.
  afterCommit(store, () => void hooks.runAfter("turn", { ...turnPayload(run), result: { status, text } }))
}
