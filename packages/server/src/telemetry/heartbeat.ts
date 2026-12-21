import { randomUUID } from "node:crypto"
import type pg from "pg"
import { collectHeartbeat } from "./collector.js"
import type { HeartbeatPayload } from "./payload.js"
import { TELEMETRY_SETTINGS_KEY } from "./settings.js"

// LiteLLM's PostHog project key. Capture keys are write-only and public by design;
// docs.litellm.ai and litellm.ai ship the same key in their page scripts.
export const POSTHOG_PROJECT_KEY = "phc_upsFA5iBuDFKnznEdV9pA5HYW8fwsLMJ8pF2p4xZzzpD"
// Tried in order. telemetry.litellm.ai proxies PostHog capture; PostHog direct is the fallback.
export const CAPTURE_ENDPOINTS = ["https://telemetry.litellm.ai", "https://us.i.posthog.com"] as const

const STATE_KEY = "telemetry.heartbeat"
// Any constant works; it only keeps replicas from sending the same day twice.
const LOCK_ID = 0x6d6f7961
const DAY_MS = 86_400_000
const MAX_WINDOW_MS = 2 * DAY_MS

export interface HeartbeatOptions {
  version: string
  endpoints?: readonly string[]
  apiKey?: string
  intervalMs?: number
  fetch?: typeof fetch
  now?: () => Date
  log?: (message: string, error?: unknown) => void
  signal?: AbortSignal
}

interface HeartbeatState { deploymentId?: string; firstSeenAt?: string; lastSentDay?: string; lastSentAt?: string }

type Client = Pick<pg.PoolClient, "query" | "release">
type Pool = { connect(): Promise<Client> }

async function saveState(client: Pick<pg.PoolClient, "query">, state: HeartbeatState): Promise<void> {
  await client.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [STATE_KEY, JSON.stringify(state)],
  )
}

async function post(payload: HeartbeatPayload, options: HeartbeatOptions, now: Date): Promise<void> {
  const body = JSON.stringify(payload.toCaptureEvent(options.apiKey ?? POSTHOG_PROJECT_KEY, now))
  const errors: string[] = []
  for (const endpoint of options.endpoints ?? CAPTURE_ENDPOINTS) {
    try {
      const response = await (options.fetch ?? fetch)(`${endpoint.replace(/\/+$/, "")}/i/v0/e/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      })
      if (response.ok) return
      errors.push(`${endpoint}: HTTP ${response.status}`)
    } catch (error) {
      errors.push(`${endpoint}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`telemetry was not accepted (${errors.join("; ")})`)
}

/**
 * Sends today's heartbeat when telemetry is on, the deployment is at least a day old,
 * and no replica has sent one today. Returns the payload it sent.
 *
 * The day is claimed and committed before the HTTP post, so no database connection is
 * held during the request and a successful send is never repeated. If the post fails,
 * the claim is released so the next hourly check retries.
 */
export async function sendHeartbeat(pool: Pool, options: HeartbeatOptions): Promise<HeartbeatPayload | undefined> {
  const now = options.now?.() ?? new Date()
  const day = now.toISOString().slice(0, 10)
  let claimed: { payload: HeartbeatPayload; previous: HeartbeatState } | undefined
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
    // Each heartbeat covers the time since the previous one, so consecutive events never
    // overlap or leave a gap however far apart the hourly checks land. After a long
    // outage (or no earlier send) it falls back to the last 24 hours.
    const lastSent = Date.parse(state.lastSentAt ?? "")
    const since = Number.isFinite(lastSent) && lastSent < now.getTime() && now.getTime() - lastSent <= MAX_WINDOW_MS
      ? new Date(lastSent)
      : new Date(now.getTime() - DAY_MS)
    const payload = await collectHeartbeat(client, state.deploymentId, options.version, since, now)
    await saveState(client, { ...state, lastSentDay: day, lastSentAt: now.toISOString() })
    await client.query("COMMIT")
    claimed = { payload, previous: state }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }

  try {
    await post(claimed.payload, options, now)
    return claimed.payload
  } catch (error) {
    // On shutdown the pool is closing; keep the claim and skip today rather than reconnect.
    if (options.signal?.aborted) throw error
    const release = await pool.connect()
    try {
      // Only undo our own claim; another replica may have sent since.
      await release.query(
        `UPDATE app_settings SET value = $2, updated_at = NOW() WHERE key = $1 AND value->>'lastSentDay' = $3`,
        [STATE_KEY, JSON.stringify(claimed.previous), day],
      )
    } finally {
      release.release()
    }
    throw error
  }
}

/** Checks hourly and sends at most one heartbeat per UTC day across all replicas. */
export function startHeartbeat(pool: Pool, options: HeartbeatOptions): () => void {
  const log = options.log ?? (() => {})
  const stopped = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, stopped.signal]) : stopped.signal
  const tick = () => {
    if (signal.aborted) return
    sendHeartbeat(pool, { ...options, signal }).catch(error => { if (!signal.aborted) log("Usage telemetry heartbeat failed", error) })
  }
  const first = setTimeout(tick, 60_000)
  const timer = setInterval(tick, options.intervalMs ?? 3_600_000)
  first.unref()
  timer.unref()
  return () => {
    stopped.abort()
    clearTimeout(first)
    clearInterval(timer)
  }
}
