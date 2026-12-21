// The only data Moyai's usage telemetry sends. Every field is a count, a boolean,
// a version string, a harness id, or the random deployment id. Adding a field here
// is the only way to send more, so review changes to this file carefully.

export const HEARTBEAT_EVENT = "moyai_heartbeat"

/** How much this deployment used each LiteLLM product in the last 24 hours. */
export class GatewayUsage {
  constructor(
    /** Agent turns, each routed through the LiteLLM AI gateway. */
    readonly aiGatewayRequests: number,
    /** Tool calls to MCP servers served by the LiteLLM MCP gateway. */
    readonly mcpToolCalls: number,
    /** Skills loaded from the LiteLLM skills gateway. */
    readonly skillLoads: number,
  ) {}

  get usesAiGateway(): boolean { return this.aiGatewayRequests > 0 }
  get usesMcpGateway(): boolean { return this.mcpToolCalls > 0 }
  get usesSkillsGateway(): boolean { return this.skillLoads > 0 }
}

/** How much Moyai itself was used in the last 24 hours. */
export class DeploymentActivity {
  constructor(
    readonly activeSessions: number,
    readonly activeUsers: number,
    readonly totalUsers: number,
    readonly pullRequests: number,
    readonly automations: number,
    readonly bots: number,
    /** Harness ids such as "claude" or "codex". */
    readonly harnesses: readonly string[],
  ) {}
}

/** One daily event for one deployment. */
export class HeartbeatPayload {
  readonly windowHours = 24

  constructor(
    /** Random UUID generated on first start. Not derived from anything about the deployment. */
    readonly deploymentId: string,
    readonly moyaiVersion: string,
    readonly gateways: GatewayUsage,
    readonly activity: DeploymentActivity,
  ) {}

  /** Flat properties as they appear in PostHog. */
  properties() {
    const { gateways: g, activity: a } = this
    return {
      deployment_id: this.deploymentId,
      moyai_version: this.moyaiVersion,
      window_hours: this.windowHours,
      ai_gateway_requests: g.aiGatewayRequests,
      mcp_tool_calls: g.mcpToolCalls,
      skill_loads: g.skillLoads,
      uses_ai_gateway: g.usesAiGateway,
      uses_mcp_gateway: g.usesMcpGateway,
      uses_skills_gateway: g.usesSkillsGateway,
      active_sessions: a.activeSessions,
      active_users: a.activeUsers,
      total_users: a.totalUsers,
      pull_requests: a.pullRequests,
      automations: a.automations,
      bots: a.bots,
      harnesses: [...a.harnesses].sort(),
    }
  }

  /** Body for PostHog's capture endpoint. `$process_person_profile: false` keeps PostHog from building a person profile. */
  toCaptureEvent(apiKey: string, timestamp: Date) {
    return {
      api_key: apiKey,
      event: HEARTBEAT_EVENT,
      distinct_id: this.deploymentId,
      timestamp: timestamp.toISOString(),
      properties: { ...this.properties(), $process_person_profile: false },
    }
  }
}
