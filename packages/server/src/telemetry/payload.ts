import { PAGES, type Page } from "@moyai/shared"

// The only data Moyai's usage telemetry sends. Every field is a count, a boolean,
// a version string, a harness id, a fixed page name, or the random deployment id. Adding a field here
// is the only way to send more, so review changes to this file carefully.

export const HEARTBEAT_EVENT = "moyai_heartbeat"

/** Which LiteLLM products this deployment used in the last 24 hours. */
export class GatewayUsage {
  constructor(
    /** Agent turns submitted in the window. Their model calls go to the deployment's LiteLLM AI gateway. Daily request volume. */
    readonly turns: number,
    /** At least one tool call went to an MCP server on the LiteLLM MCP gateway. */
    readonly usesMcpGateway: boolean,
    /** At least one skill was loaded from the LiteLLM skills gateway. */
    readonly usesSkillsGateway: boolean,
  ) {}

  get usesAiGateway(): boolean { return this.turns > 0 }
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

/** How often each web app page was opened on the last full UTC day. Totals only: nothing says who opened it. */
export class PageUsage {
  constructor(private readonly pages: ReadonlyMap<Page, { views: number; visitors: number }>) {}

  /** Every page is listed, so an unused page shows up as 0 rather than missing. */
  properties(): Record<`page_views_${Page}` | `page_visitors_${Page}`, number> {
    return Object.fromEntries(PAGES.flatMap(page => [
      [`page_views_${page}`, this.pages.get(page)?.views ?? 0],
      [`page_visitors_${page}`, this.pages.get(page)?.visitors ?? 0],
    ])) as Record<`page_views_${Page}` | `page_visitors_${Page}`, number>
  }
}

/** One daily event for one deployment. */
export class HeartbeatPayload {
  constructor(
    /** Random UUID generated on first start. Not derived from anything about the deployment. */
    readonly deploymentId: string,
    readonly moyaiVersion: string,
    readonly gateways: GatewayUsage,
    readonly activity: DeploymentActivity,
    readonly pages: PageUsage,
    /** Hours since the previous heartbeat, so windows line up back to back. Usually about 24. */
    readonly windowHours = 24,
  ) {}

  /** Flat properties as they appear in PostHog. */
  properties() {
    const { gateways: g, activity: a } = this
    return {
      deployment_id: this.deploymentId,
      moyai_version: this.moyaiVersion,
      window_hours: this.windowHours,
      turns: g.turns,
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
      ...this.pages.properties(),
    }
  }

  /** Body for PostHog's capture endpoint. `$process_person_profile: false` keeps PostHog from building a person profile. */
  toCaptureEvent(apiKey: string, timestamp: Date, uuid?: string) {
    return {
      api_key: apiKey,
      // A fixed uuid lets PostHog drop a resent copy of the same event.
      ...(uuid ? { uuid } : {}),
      event: HEARTBEAT_EVENT,
      distinct_id: this.deploymentId,
      timestamp: timestamp.toISOString(),
      properties: { ...this.properties(), $process_person_profile: false },
    }
  }
}
