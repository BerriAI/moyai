import type { Run, Session } from "@moyai/shared"
import { isChatSurfaceId } from "../agentchat/types.js"
import { taskFollowupPrefix, wakePrefix } from "../runtime/tasks.js"
import { WorkspaceAccessRevoked } from "../workspace/messages.js"
import { workspaceReply } from "../workspace/reply.js"

export interface TurnActor {
  userId: string
  teamId: string | null
  interactive: boolean
  loginRevision?: string | null
  queuedLoginRevision?: string | null
}

export type WorkspaceTools = (
  session: Session, run: Run, actor: TurnActor, source: unknown,
) => Promise<{ slackToken?: string; slackScope?: "wake"; slackOrigin?: boolean; instructions: string } | undefined>

export class SlackCredentials {
  constructor(private readonly tools?: WorkspaceTools) {}

  async forTurn(session: Session, run: Run, actor: TurnActor, source: unknown) {
    // An automation's task turn gets its creator's Slack tools as a private chat
    // would: no originating thread, so whatever started it selects no destination.
    if (run.initiatorSource === "automation") return this.tools?.(session, run, actor, undefined).catch(() => undefined)
    const turn = this.tools?.(session, run, actor, source).catch(error => {
      // A wake or an owner-access child result must not run once its Slack consent is gone.
      if (error instanceof WorkspaceAccessRevoked || (source && (run.operationKey.startsWith(wakePrefix)
        || (actor.interactive && run.operationKey.startsWith(taskFollowupPrefix))))) throw error
      return undefined
    })
    // Slack tools belong to Slack and web turns. Another chat surface's turn (for
    // example Microsoft Teams) runs without them; the tools callback only runs that
    // surface's access check, which still stops an unlinked owner's turn.
    const kind = source && typeof source === "object" && "kind" in source ? source.kind : undefined
    if (isChatSurfaceId(kind) && kind !== "slack") {
      await turn
      return
    }
    return turn
  }

  reply(source: unknown) {
    return workspaceReply(source)
  }
}
