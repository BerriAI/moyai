import type { Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import { automationCreator, humanRunPrincipal } from "./grants.js"

export function adminMcpSession(run: Run, session: Session) {
  return !session.botId && !session.unpersonalized && session.userId === run.initiatorUserId &&
    (run.initiatorSource === "web" || run.initiatorSource === "slack" || run.initiatorSource === "teams")
}

export class GatewayCredentials {
  constructor(private readonly store: Store, private readonly gateway: LiteLLMGateway) {}

  // Only the caller's personal key or signed-in identity, never the service credential.
  delegationRequest(userId: string, revision: string) {
    const login = this.gateway.login
    if (!login?.connectorRequest) return undefined
    return (path: string, init: RequestInit) => login.connectorRequest!(userId, path, init, revision)
  }

  async forTurn(run: Run, session: Session, traceparent: string, tools: boolean, revision?: string,
    skills?: Parameters<LiteLLMGateway["runnerAccess"]>[5], mcp?: Parameters<LiteLLMGateway["runnerAccess"]>[6]) {
    if (run.initiatorSource === "connector") {
      if (run.initiatorUserId !== session.userId || typeof mcp !== "object" || !mcp.connectorId) throw new SignInRequired()
      return this.gateway.runnerAccess(session.userId, run.id, traceparent, false, revision, undefined, mcp, run.modelId)
    }
    if (run.initiatorSource !== "automation") {
      return this.gateway.runnerAccess(humanRunPrincipal(run), run.id, traceparent, tools, revision, skills, mcp, run.modelId)
    }
    const service = await this.gateway.runnerAccess(null, run.id, traceparent, false, undefined, undefined, undefined, run.modelId)
    const creator = mcp === "task" && await automationCreator(this.store, run, session)
    if (!creator) return service
    try {
      // Inference stays on the service model credential. With tools, the task
      // turn also gets its creator's skills, image and additional-model access.
      const access = await this.gateway.runnerAccess(run.initiatorUserId ?? null, run.id, traceparent, tools, undefined, skills, "automation", run.modelId)
      if (access.teamId !== creator.teamId) return service
      return {
        ...service, gatewayRevision: access.gatewayRevision, gatewayMcpToken: access.gatewayMcpToken, gatewayImageToken: access.gatewayImageToken,
        gatewayScriptToken: access.gatewayScriptToken, skills: access.skills,
      }
    } catch (error) {
      if (error instanceof SignInRequired) return service
      throw error
    }
  }
}
