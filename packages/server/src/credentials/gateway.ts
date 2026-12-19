import type { Run, Session } from "@moyai/shared"
import { findDirectoryUser } from "../auth/accounts.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import { humanRunPrincipal } from "./grants.js"

export async function automationMcpCreator(store: Store, run: Run, session: Session) {
  if (run.initiatorSource !== "automation" || !run.initiatorUserId || !session.automationId ||
      run.sessionId !== session.id || session.taskKey !== run.operationKey) return
  const [automation, creator] = await Promise.all([
    store.getAutomation(session.automationId), findDirectoryUser(store, run.initiatorUserId),
  ])
  if (!automation || automation.ownerId !== run.initiatorUserId || session.userId !== automation.ownerId ||
      !creator || creator.disabled || creator.teamId !== session.teamId) return
  return { creator, automation }
}

export class GatewayCredentials {
  constructor(private readonly store: Store, private readonly gateway: LiteLLMGateway) {}

  async forTurn(run: Run, session: Session, traceparent: string, tools: boolean, revision?: string,
    skills?: Parameters<LiteLLMGateway["runnerAccess"]>[5], mcp?: Parameters<LiteLLMGateway["runnerAccess"]>[6]) {
    if (run.initiatorSource !== "automation") {
      return this.gateway.runnerAccess(humanRunPrincipal(run), run.id, traceparent, tools, revision, skills, mcp)
    }
    const service = await this.gateway.runnerAccess(null, run.id, traceparent)
    const grant = mcp === "task" && await automationMcpCreator(this.store, run, session)
    if (!grant) return service
    try {
      const access = await this.gateway.runnerAccess(
        run.initiatorUserId ?? null, run.id, traceparent, false, undefined, grant.automation.skills ?? [], "task")
      return access.teamId === grant.creator.teamId
        ? { ...service, gatewayMcpToken: access.gatewayMcpToken, skills: access.skills }
        : service
    } catch (error) {
      if (error instanceof SignInRequired) return service
      throw error
    }
  }
}
