import type { Run, Session } from "@moyai/shared"

/** Who a turn runs for. Kept apart from any chat surface so the turn loop can name it. */
export interface TurnActor {
  userId: string
  teamId: string | null
  interactive: boolean
  loginRevision?: string | null
  queuedLoginRevision?: string | null
}

/** What a chat workspace grants one turn. Each surface decides it from the turn's source. */
export type WorkspaceTools = (
  session: Session, run: Run, actor: TurnActor, source: unknown,
) => Promise<{ slackToken?: string; slackScope?: "wake"; slackOrigin?: boolean; instructions: string } | undefined>
