import type pg from "pg"
import { DeploymentActivity, GatewayUsage, HeartbeatPayload } from "./payload.js"

// Claude Code names MCP tools mcp__<server>__<tool>; other ACP harnesses use <server>/<tool> or <server>.<tool>.
export const MCP_GATEWAY_TOOL = String.raw`(^|[\s:])(mcp__litellm__|litellm[./])`
export const SKILL_LOAD_TOOL = String.raw`(^|[\s:])(mcp__skills__load_skill|skills[./]load_skill)$`

type Query = Pick<pg.PoolClient, "query">

function count(row: Record<string, unknown> | undefined, key: string): number {
  return Number(row?.[key] ?? 0)
}

/** Reads exact counts for the window starting at `since` from the deployment's own Postgres. */
export async function collectHeartbeat(client: Query, deploymentId: string, version: string, since: Date): Promise<HeartbeatPayload> {
  // One pooled client cannot run queries in parallel, so these run in order.
  const activity = (await client.query(
    `SELECT count(*) AS turns, count(DISTINCT session_id) AS sessions,
            count(DISTINCT initiator_user_id) AS users,
            coalesce(array_agg(DISTINCT harness_id), '{}') AS harnesses
     FROM runs WHERE started_at >= $1`,
    [since],
  )).rows[0]
  // A tool call is streamed as several events with the same callId, so count distinct calls.
  // Only the tool name is read, never its input or output.
  const tools = (await client.query(
    `SELECT count(DISTINCT (e.session_id, e.payload->>'callId')) FILTER (WHERE e.payload->>'name' ~ $2) AS mcp,
            count(DISTINCT (e.session_id, e.payload->>'callId')) FILTER (WHERE e.payload->>'name' ~ $3) AS skills
     FROM session_events e
     WHERE e.kind = 'tool_call' AND e.created_at >= $1
       AND e.session_id IN (SELECT session_id FROM runs WHERE started_at >= $1 - interval '1 day')`,
    [since, MCP_GATEWAY_TOOL, SKILL_LOAD_TOOL],
  )).rows[0]
  const users = (await client.query(`SELECT count(*) AS n FROM users WHERE NOT disabled`)).rows[0]
  const pulls = (await client.query(`SELECT count(*) AS n FROM session_pull_requests WHERE updated_at >= $1`, [since])).rows[0]
  const automations = (await client.query(`SELECT count(*) AS n FROM automations`)).rows[0]
  const bots = (await client.query(`SELECT count(*) AS n FROM bots`)).rows[0]

  return new HeartbeatPayload(
    deploymentId,
    version,
    new GatewayUsage(count(activity, "turns"), count(tools, "mcp"), count(tools, "skills")),
    new DeploymentActivity(
      count(activity, "sessions"),
      count(activity, "users"),
      count(users, "n"),
      count(pulls, "n"),
      count(automations, "n"),
      count(bots, "n"),
      Array.isArray(activity?.harnesses) ? activity.harnesses.map(String) : [],
    ),
  )
}
