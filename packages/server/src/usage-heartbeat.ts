import { randomUUID } from "node:crypto"
import type pg from "pg"
import type { Store } from "./db/store.js"

// One anonymous event per deployment per UTC day so we can see which LiteLLM products
// (AI gateway, MCP gateway, skills gateway) each Moyai deployment uses.
// It sends counts only: no prompts, names, emails, repositories, MCP servers or skills.
// On by default; admins turn it off in Settings > Telemetry.

export const HEARTBEAT_EVENT = "moyai_heartbeat"
export const TELEMETRY_ENDPOINT = "https://telemetry.litellm.ai"
// PostHog project key. Capture keys are write-only and meant to ship in clients.
// Empty until the project is chosen; the heartbeat stays idle while it is empty.
export const POSTHOG_PROJECT_KEY = ""
export const TELEMETRY_SETTINGS_KEY = "telemetry"
const STATE_KEY = "telemetry.heartbeat"
// Any constant works; it only keeps replicas from sending the same day twice.
const LOCK_ID = 0x6d6f7961
const DAY_MS = 86_400_000

// Claude Code names MCP tools mcp__<server>__<tool>; other ACP harnesses use <server>/<tool> or <server>.<tool>.
export const MCP_GATEWAY_TOOL = String.raw`(^|[\s:])(mcp__litellm__|litellm[./])`
export const SKILL_LOAD_TOOL = String.raw`(^|[\s:])(mcp__skills__load_skill|skills[./]load_skill)$`

export interface HeartbeatOptions {
  version: string
  endpoint?: string
  apiKey?: string
  intervalMs?: number
  fetch?: typeof fetch
  now?: () => Date
  log?: (message: string, error?: unknown) => void
}

export interface HeartbeatProperties {
  deployment_id: string
  moyai_version: string
  window_hours: 24
  ai_gateway_requests: number
  mcp_tool_calls: number
  skill_loads: number
  uses_ai_gateway: boolean
  uses_mcp_gateway: boolean
  uses_skills_gateway: boolean
  active_sessions: number
  active_users: number
  total_users: number
  pull_requests: number
  automations: number
  bots: number
  harnesses: string[]
}

interface HeartbeatState { deploymentId?: string; firstSeenAt?: string; lastSentDay?: string }

type Client = Pick<pg.PoolClient, "query" | "release">
type Pool = { connect(): Promise<Client> }

export async function readTelemetryEnabled(store: Pick<Store, "getSetting">): Promise<boolean> {
  return (await store.getSetting(TELEMETRY_SETTINGS_KEY))?.value.enabled !== false
}

export async function writeTelemetryEnabled(store: Pick<Store, "putSetting">, enabled: boolean): Promise<void> {
  await store.putSetting(TELEMETRY_SETTINGS_KEY, { enabled })
}

function count(row: Record<string, unknown> | undefined, key: string): number {
  return Number(row?.[key] ?? 0)
}

export async function collectHeartbeat(
  client: Pick<pg.PoolClient, "query">,
  deploymentId: string,
  version: string,
  since: Date,
): Promise<HeartbeatProperties> {
  // One pooled client cannot run queries in parallel, so these run in order.
  const queries: Array<[string, unknown[]?]> = [
    [
      `SELECT count(*) AS turns, count(DISTINCT session_id) AS sessions,
              count(DISTINCT initiator_user_id) AS users,
              coalesce(array_agg(DISTINCT harness_id), '{}') AS harnesses
       FROM runs WHERE started_at >= $1`,
      [since],
    ],
    // A tool call is streamed as several events with the same callId, so count distinct calls.
    [
      `SELECT count(DISTINCT (e.session_id, e.payload->>'callId')) FILTER (WHERE e.payload->>'name' ~ $2) AS mcp,
              count(DISTINCT (e.session_id, e.payload->>'callId')) FILTER (WHERE e.payload->>'name' ~ $3) AS skills
       FROM session_events e
       WHERE e.kind = 'tool_call' AND e.created_at >= $1
         AND e.session_id IN (SELECT session_id FROM runs WHERE started_at >= $1 - interval '1 day')`,
      [since, MCP_GATEWAY_TOOL, SKILL_LOAD_TOOL],
    ],
    [`SELECT count(*) AS n FROM users WHERE NOT disabled`],
    [`SELECT count(*) AS n FROM session_pull_requests WHERE updated_at >= $1`, [since]],
    [`SELECT count(*) AS n FROM automations`],
    [`SELECT count(*) AS n FROM bots`],
  ]
  const results: pg.QueryResult[] = []
  for (const [sql, params] of queries) results.push(await client.query(sql, params))
  const [activity, tools, users, pulls, automations, bots] = results
  const a = activity.rows[0]
  const t = tools.rows[0]
  const turns = count(a, "turns")
  const mcp = count(t, "mcp")
  const skills = count(t, "skills")
  return {
    deployment_id: deploymentId,
    moyai_version: version,
    window_hours: 24,
    ai_gateway_requests: turns,
    mcp_tool_calls: mcp,
    skill_loads: skills,
    uses_ai_gateway: turns > 0,
    uses_mcp_gateway: mcp > 0,
    uses_skills_gateway: skills > 0,
    active_sessions: count(a, "sessions"),
    active_users: count(a, "users"),
    total_users: count(users.rows[0], "n"),
    pull_requests: count(pulls.rows[0], "n"),
    automations: count(automations.rows[0], "n"),
    bots: count(bots.rows[0], "n"),
    harnesses: Array.isArray(a?.harnesses) ? [...a.harnesses].sort() : [],
  }
}

async function saveState(client: Pick<pg.PoolClient, "query">, state: HeartbeatState): Promise<void> {
  await client.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [STATE_KEY, JSON.stringify(state)],
  )
}

/**
 * Sends today's heartbeat when telemetry is on, the deployment is at least a day old,
 * and no replica has sent one today. Returns the properties it sent.
 */
export async function sendHeartbeat(pool: Pool, options: HeartbeatOptions): Promise<HeartbeatProperties | undefined> {
  const apiKey = options.apiKey ?? POSTHOG_PROJECT_KEY
  if (!apiKey) return undefined
  const now = options.now?.() ?? new Date()
  const day = now.toISOString().slice(0, 10)
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const locked = await client.query("SELECT pg_try_advisory_xact_lock($1) AS ok", [LOCK_ID])
    if (!locked.rows[0]?.ok) {
      await client.query("ROLLBACK")
      return undefined
    }
    const settings = await client.query("SELECT key, value FROM app_settings WHERE key = ANY($1)", [[TELEMETRY_SETTINGS_KEY, STATE_KEY]])
    const byKey = new Map(settings.rows.map(row => [row.key as string, row.value as Record<string, unknown>]))
    if (byKey.get(TELEMETRY_SETTINGS_KEY)?.enabled === false) {
      await client.query("ROLLBACK")
      return undefined
    }
    const state = (byKey.get(STATE_KEY) ?? {}) as HeartbeatState
    // Wait a full day after first start so admins can turn telemetry off before anything is sent.
    const firstSeen = Date.parse(state.firstSeenAt ?? "")
    if (!state.deploymentId || !Number.isFinite(firstSeen)) {
      await saveState(client, { deploymentId: state.deploymentId || randomUUID(), firstSeenAt: now.toISOString() })
      await client.query("COMMIT")
      return undefined
    }
    if (now.getTime() - firstSeen < DAY_MS || state.lastSentDay === day) {
      await client.query("ROLLBACK")
      return undefined
    }
    const properties = await collectHeartbeat(client, state.deploymentId, options.version, new Date(now.getTime() - DAY_MS))
    const endpoint = (options.endpoint ?? TELEMETRY_ENDPOINT).replace(/\/+$/, "")
    const response = await (options.fetch ?? fetch)(`${endpoint}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        event: HEARTBEAT_EVENT,
        distinct_id: state.deploymentId,
        timestamp: now.toISOString(),
        properties: { ...properties, $process_person_profile: false },
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`telemetry endpoint returned HTTP ${response.status}`)
    await saveState(client, { ...state, lastSentDay: day })
    await client.query("COMMIT")
    return properties
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** Checks hourly and sends at most one heartbeat per UTC day across all replicas. */
export function startHeartbeat(pool: Pool, options: HeartbeatOptions): () => void {
  const log = options.log ?? (() => {})
  const tick = () => {
    sendHeartbeat(pool, options).catch(error => log("Usage heartbeat failed", error))
  }
  const first = setTimeout(tick, 60_000)
  const timer = setInterval(tick, options.intervalMs ?? 3_600_000)
  first.unref()
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
