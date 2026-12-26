import type { Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { actingFor, type GatewayService } from "../gateway/agent-sessions.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import { automationCreator, humanRunPrincipal } from "./grants.js"

type GatewayAccess = Awaited<ReturnType<LiteLLMGateway["runnerAccess"]>>
type RunnerAccess = Pick<GatewayAccess, "gatewayBaseUrl" | "gatewayApiKey"> & Partial<GatewayAccess> & {
  gatewayServices?: { url: string; token: string; available: GatewayService[] }
}

export class GatewayCredentials {
  constructor(private readonly store: Store, private readonly gateway: LiteLLMGateway) {}

  async forTurn(run: Run, session: Session, traceparent: string, tools: boolean, revision?: string,
    skills?: Parameters<LiteLLMGateway["runnerAccess"]>[5], mcp?: Parameters<LiteLLMGateway["runnerAccess"]>[6]): Promise<RunnerAccess> {
    if (run.initiatorSource === "connector") {
      if (run.initiatorUserId !== session.userId || typeof mcp !== "object" || !mcp.connectorId) throw new SignInRequired()
      return this.gateway.runnerAccess(session.userId, run.id, traceparent, false, revision, undefined, mcp, run.modelId)
    }
    if (run.initiatorSource !== "automation") {
      const userId = humanRunPrincipal(run)
      const access = await this.gateway.runnerAccess(userId, run.id, traceparent, tools, revision, skills, mcp, run.modelId)
      return { ...access, gatewayServices: await this.services(run, session, userId, access) }
    }
    const service: RunnerAccess = await this.gateway.runnerAccess(null, run.id, traceparent, false, undefined, undefined, undefined, run.modelId)
    const creator = mcp === "task" && await automationCreator(this.store, run, session)
    if (!creator) return service
    try {
      // Inference stays on the service model credential. With tools, the task
      // turn also gets its creator's skills, image and additional-model access.
      const access = await this.gateway.runnerAccess(run.initiatorUserId ?? null, run.id, traceparent, tools, undefined, skills, "automation")
      if (access.teamId !== creator.teamId) return service
      return {
        ...service, gatewayMcpToken: access.gatewayMcpToken, gatewayImageToken: access.gatewayImageToken,
        gatewayScriptToken: access.gatewayScriptToken, skills: access.skills,
      }
    } catch (error) {
      if (error instanceof SignInRequired) return service
      throw error
    }
  }

  /** The APIs and databases this turn can use through LiteLLM. A bot only gets the tools its owner picked, and these are not among them. */
  private async services(run: Run, session: Session, userId: string | null, access: RunnerAccess) {
    const { agentSessions, login } = this.gateway
    if (!agentSessions || !login || !userId || !access.gatewayServiceToken || session.botId) return undefined
    const { user } = await login.account(userId, undefined, "task")
    const available = (await agentSessions.services(run, actingFor(user))).filter(({ status }) => status !== "not_allowed")
    return available.length
      ? { url: access.gatewayBaseUrl.replace(/\/v1$/, "/apis/"), token: access.gatewayServiceToken, available } : undefined
  }
}
