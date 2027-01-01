import { HookRunner } from "@moyai/core"
import type { Run, Session } from "@moyai/shared"
import type { TurnActor, WorkspaceTools } from "../workspace/tools.js"

/** What a before("turn") hook receives, and may replace, while a turn's runner request is built. */
export interface TurnHookPayload {
  session: Session
  run: Run
  actor: TurnActor
  /** The source of the message that started the turn, as its surface signed it. */
  source: unknown
  /** What a chat workspace grants this turn. A hook sets it; the turn runs without one otherwise. */
  workspace?: Awaited<ReturnType<WorkspaceTools>>
}

export type TurnHooks = HookRunner<{ turn: TurnHookPayload; tool: unknown }>

export const createTurnHooks = (): TurnHooks => new HookRunner()

/**
 * Runs the before("turn") hooks and returns the workspace grant they settled on.
 * A hook that throws blocks the turn with its own error, so a revoked link still
 * surfaces as WorkspaceAccessRevoked.
 */
export async function workspaceForTurn(hooks: TurnHooks, payload: TurnHookPayload) {
  const result = await hooks.runBefore("turn", payload)
  if (result.blocked) throw result.error
  return result.payload.workspace
}
