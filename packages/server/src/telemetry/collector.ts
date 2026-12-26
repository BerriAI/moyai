import type pg from "pg"
import { DeploymentActivity, GatewayUsage, HeartbeatPayload } from "./payload.js"
import { readPageUsage } from "./pages.js"
import { USAGE_KEYS, USAGE_WRITE_INTERVAL_MS } from "./usage.js"

type Query = Pick<pg.PoolClient, "query">

function count(row: Record<string, unknown> | undefined, key: string): number {
  return Number(row?.[key] ?? 0)
}

/**
 * Reads exact values for the window [since, until) from the deployment's own Postgres.
 *
 * MCP and skills use is a latest-use timestamp, so it has no upper bound: any use at or
 * after `since` counts. With `consumeUsage`, the timestamps it read are deleted (only if
 * unchanged), so each use is reported by exactly one heartbeat and a use recorded while
 * this runs is left for the next one.
 */
export async function collectHeartbeat(
  client: Query, deploymentId: string, version: string, since: Date, until: Date,
  { consumeUsage = false, lateUsage = false }: { consumeUsage?: boolean; lateUsage?: boolean } = {},
): Promise<HeartbeatPayload> {
  // One pooled client cannot run queries in parallel, so these run in order.
  const activity = (await client.query(
    `SELECT count(*) AS turns, count(DISTINCT session_id) AS sessions,
            count(DISTINCT initiator_user_id) AS users,
            coalesce(array_agg(DISTINCT harness_id), '{}') AS harnesses
     FROM runs WHERE started_at >= $1 AND started_at < $2`,
    [since, until],
  )).rows[0]
  // Timestamps written by the gateway relay when it forwards an MCP call or a remote skill load.
  const usage = await client.query(
    "SELECT key, value->>'at' AS at FROM app_settings WHERE key = ANY($1)",
    [[USAGE_KEYS.mcp, USAGE_KEYS.skills]],
  )
  // A throttled use is written up to one write interval after it happened, so it can land
  // after the window it belongs to was claimed. With `lateUsage` (the previous window was
  // collected with `consumeUsage`, which deleted every stamp it saw), looking back that far
  // only picks up such late uses, never one already reported.
  const earliest = since.getTime() - (lateUsage ? USAGE_WRITE_INTERVAL_MS : 0)
  const usedSince = (key: string) => usage.rows.some(row => row.key === key && Date.parse(row.at) >= earliest)
  if (consumeUsage) {
    for (const row of usage.rows) {
      await client.query("DELETE FROM app_settings WHERE key = $1 AND value->>'at' = $2", [row.key, row.at])
    }
  }
  const users = (await client.query(`SELECT count(*) AS n FROM users WHERE NOT disabled`)).rows[0]
  const pulls = (await client.query(`SELECT count(*) AS n FROM session_pull_requests WHERE updated_at >= $1 AND updated_at < $2`, [since, until])).rows[0]
  const automations = (await client.query(`SELECT count(*) AS n FROM automations`)).rows[0]
  // Whole UTC days from the day `since` falls on up to the day `until` falls on, which
  // hasn't ended yet. Back-to-back windows therefore cover each day exactly once.
  const pages = await readPageUsage(client, since, until)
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
    Math.round((until.getTime() - since.getTime()) / 360_000) / 10,
  )
}
