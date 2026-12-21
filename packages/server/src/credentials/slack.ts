import type { Run, Session } from "@moyai/shared"
import { isChatSurfaceId } from "../agentchat/types.js"
import { wakePrefix } from "../runtime/tasks.js"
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
) => Promise<{ slackToken?: string; slackScope?: "wake"; instructions: string } | undefined>

export class SlackCredentials {
  constructor(private readonly tools?: WorkspaceTools) {}

  forTurn(session: Session, run: Run, actor: TurnActor, source: unknown) {
    if (run.initiatorSource === "automation") return
    // Slack tools belong to Slack and web turns. Another chat surface's turn
    // (for example Microsoft Teams) runs without them instead of failing as revoked.
    const kind = source && typeof source === "object" && "kind" in source ? source.kind : undefined
    if (isChatSurfaceId(kind) && kind !== "slack") return
    return this.tools?.(session, run, actor, source).catch(error => {
      if (error instanceof WorkspaceAccessRevoked || (source && run.operationKey.startsWith(wakePrefix))) throw error
      return undefined
    })
  }

  reply(source: unknown) {
    return workspaceReply(source)
  }
}
