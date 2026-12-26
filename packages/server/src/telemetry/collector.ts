import type pg from "pg"
import { DeploymentActivity, GatewayUsage, HeartbeatPayload } from "./payload.js"
import { readPageUsage } from "./pages.js"
import { USAGE_KEYS } from "./usage.js"

type Query = Pick<pg.PoolClient, "query">

function count(row: Record<string, unknown> | undefined, key: string): number {
  return Number(row?.[key] ?? 0)
}

/** Reads exact values for the window starting at `since` from the deployment's own Postgres. */
export async function collectHeartbeat(client: Query, deploymentId: string, version: string, since: Date): Promise<HeartbeatPayload> {
  // One pooled client cannot run queries in parallel, so these run in order.
  const activity = (await client.query(
    `SELECT count(*) AS turns, count(DISTINCT session_id) AS sessions,
            count(DISTINCT initiator_user_id) AS users,
            coalesce(array_agg(DISTINCT harness_id), '{}') AS harnesses
     FROM runs WHERE started_at >= $1`,
    [since],
  )).rows[0]
  // Timestamps written by the gateway relay when it forwards an MCP call or a remote skill load.
  const usage = await client.query(
    "SELECT key, value->>'at' AS at FROM app_settings WHERE key = ANY($1)",
    [[USAGE_KEYS.mcp, USAGE_KEYS.skills]],
  )
  const usedSince = (key: string) => usage.rows.some(row => row.key === key && Date.parse(row.at) >= since.getTime())
  const users = (await client.query(`SELECT count(*) AS n FROM users WHERE NOT disabled`)).rows[0]
  const pulls = (await client.query(`SELECT count(*) AS n FROM session_pull_requests WHERE updated_at >= $1`, [since])).rows[0]
  const automations = (await client.query(`SELECT count(*) AS n FROM automations`)).rows[0]
  // `since` is 24 hours ago, so its UTC day is the last full one.
  const pages = await readPageUsage(client, since)
  const bots = (await client.query(`SELECT count(*) AS n FROM bots`)).rows[0]

  return new HeartbeatPayload(
    deploymentId,
    version,
    new GatewayUsage(count(activity, "turns"), usedSince(USAGE_KEYS.mcp), usedSince(USAGE_KEYS.skills)),
    new DeploymentActivity(
      count(activity, "sessions"),
      count(activity, "users"),
      count(users, "n"),
      count(pulls, "n"),
      count(automations, "n"),
      count(bots, "n"),
      Array.isArray(activity?.harnesses) ? activity.harnesses.map(String) : [],
    ),
    pages,
  )
}
