import { randomUUID } from "node:crypto"
import type pg from "pg"
import { collectHeartbeat, type UsageStamps } from "./collector.js"
import type { HeartbeatPayload } from "./payload.js"
import { prunePageUsage } from "./pages.js"
import { TELEMETRY_SETTINGS_KEY } from "./settings.js"

// LiteLLM's PostHog project key. Capture keys are write-only and public by design;
// docs.litellm.ai and litellm.ai ship the same key in their page scripts.
export const POSTHOG_PROJECT_KEY = "phc_upsFA5iBuDFKnznEdV9pA5HYW8fwsLMJ8pF2p4xZzzpD"
// LiteLLM's telemetry host, which proxies PostHog capture.
export const CAPTURE_ENDPOINT = "https://telemetry.litellm.ai"

const STATE_KEY = "telemetry.heartbeat"
// Any constant works; it only keeps replicas from claiming the same day twice.
const LOCK_ID = 0x6d6f7961
const DAY_MS = 86_400_000
// A window ends this long before the send, so turns whose transaction commits a moment
// after their started_at timestamp are already visible when their window is counted.
export const SETTLE_MS = 10 * 60_000

export interface HeartbeatOptions {
  version: string
  endpoint?: string
  apiKey?: string
  intervalMs?: number
  fetch?: typeof fetch
  now?: () => Date
  log?: (message: string, error?: unknown) => void
  signal?: AbortSignal
}

type CaptureEvent = Omit<ReturnType<HeartbeatPayload["toCaptureEvent"]>, "api_key"> & { uuid: string }
interface PendingEvent { day: string; event: CaptureEvent }
interface HeartbeatState {
  deploymentId?: string
  firstSeenAt?: string
  /** UTC day of the latest claimed heartbeat. */
  lastSentDay?: string
  /** End of the latest claimed window; the next window starts here. */
  windowEnd?: string
  /** Claimed event not yet accepted by PostHog; resent until it is. */
  pending?: PendingEvent
  /** Latest MCP and skills use stamps already reported, by settings key. */
  usageReported?: UsageStamps
}

type Client = Pick<pg.PoolClient, "query" | "release">
type Pool = { connect(): Promise<Client> }

async function saveState(client: Pick<pg.PoolClient, "query">, state: HeartbeatState): Promise<void> {
  await client.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [STATE_KEY, JSON.stringify(state)],
  )
}

async function post(event: CaptureEvent, options: HeartbeatOptions): Promise<void> {
  const endpoint = (options.endpoint ?? CAPTURE_ENDPOINT).replace(/\/+$/, "")
  const timeout = AbortSignal.timeout(10_000)
  let response: Response
  try {
    response = await (options.fetch ?? fetch)(`${endpoint}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: options.apiKey ?? POSTHOG_PROJECT_KEY, ...event }),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    })
  } catch (error) {
    throw new Error(`telemetry was not accepted (${endpoint}: ${error instanceof Error ? error.message : String(error)})`)
  }
  if (!response.ok) throw new Error(`telemetry was not accepted (${endpoint}: HTTP ${response.status})`)
}

/**
 * Sends today's heartbeat when telemetry is on, the deployment is at least a day old,
 * and no replica has claimed today. Returns the event it sent.
 *
 * Claiming a day collects the window, stores the finished event as `pending` and moves
 * `windowEnd`, all in one transaction. The HTTP post happens afterwards without holding
 * a database connection. Until the post succeeds, every check resends that same event
 * (same `uuid`, so PostHog keeps one copy) and no new window is collected. A failed,
 * aborted or crashed send therefore loses nothing and never overlaps the next window.
 */
export async function sendHeartbeat(pool: Pool, options: HeartbeatOptions): Promise<CaptureEvent | undefined> {
  let pending: PendingEvent | undefined
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    // Windows use the database clock, the same clock that stamps runs.started_at.
    const now = options.now?.() ?? new Date((await client.query("SELECT now() AS now")).rows[0].now)
    const day = now.toISOString().slice(0, 10)
    const locked = await client.query("SELECT pg_try_advisory_xact_lock($1) AS ok", [LOCK_ID])
    if (!locked.rows[0]?.ok) {
      await client.query("ROLLBACK")
      return undefined
    }
    const settings = await client.query("SELECT key, value, updated_at FROM app_settings WHERE key = ANY($1)", [[TELEMETRY_SETTINGS_KEY, STATE_KEY]])
    const byKey = new Map(settings.rows.map(row => [row.key as string, row as { value: Record<string, unknown>; updated_at: Date }]))
    const stateRow = byKey.get(STATE_KEY)
    const state = (stateRow?.value ?? {}) as HeartbeatState
    // Off means nothing is sent. Once it's back on, the next event covers the time since
    // the last one, so no turn is lost or counted twice.
    if (byKey.get(TELEMETRY_SETTINGS_KEY)?.value.enabled === false) {
      await client.query("ROLLBACK")
      return undefined
    }
    // Wait a full day after first start so admins can turn telemetry off before anything is sent.
    const firstSeen = Date.parse(state.firstSeenAt ?? "")
    if (!state.deploymentId || !Number.isFinite(firstSeen)) {
      await saveState(client, { deploymentId: state.deploymentId || randomUUID(), firstSeenAt: now.toISOString() })
      await client.query("COMMIT")
      return undefined
    }
    if (state.pending) {
      pending = state.pending
      await client.query("ROLLBACK")
    } else if (now.getTime() - firstSeen < DAY_MS || state.lastSentDay === day) {
      await client.query("ROLLBACK")
      return undefined
    } else {
      const until = new Date(now.getTime() - SETTLE_MS)
      const since = windowStart(state, until, stateRow ? new Date(stateRow.updated_at) : undefined)
      const usageReported: UsageStamps = { ...state.usageReported }
      const payload = await collectHeartbeat(client, state.deploymentId, options.version, since, until, {
        // Only a window that follows one collected by this code knows which stamps it reported.
        lateUsage: Boolean(state.windowEnd),
        reported: state.usageReported,
        seen: usageReported,
      })
      // Days before `until`'s are now in this event, so they are no longer needed.
      await prunePageUsage(client, until)
      const uuid = randomUUID()
      const { api_key: _key, ...event } = payload.toCaptureEvent("", now, uuid)
      pending = { day, event: { ...event, uuid } }
      await saveState(client, {
        deploymentId: state.deploymentId, firstSeenAt: state.firstSeenAt, lastSentDay: day, windowEnd: until.toISOString(), pending, usageReported,
      })
      await client.query("COMMIT")
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }

  if (!pending) return undefined
  await post(pending.event, options)
  try {
    const done = await pool.connect()
    try {
      await done.query(
        `UPDATE app_settings SET value = value - 'pending', updated_at = NOW()
         WHERE key = $1 AND value->'pending'->'event'->>'uuid' = $2`,
        [STATE_KEY, pending.event.uuid],
      )
    } finally {
      done.release()
    }
  } catch (error) {
    // The next check resends the same uuid, which PostHog deduplicates.
    options.log?.("Usage telemetry sent but not marked delivered", error)
  }
  return pending.event
}

/**
 * Start of the next window: the end of the previous one, so windows sit back to back
 * however long a server was down or an event waited to be delivered (`window_hours`
 * shows the span). With no earlier window it covers the 24 hours before `until`.
 */
function windowStart(state: HeartbeatState, until: Date, savedAt?: Date): Date {
  const end = until.getTime()
  const fallback = end - DAY_MS
  const windowEnd = Date.parse(state.windowEnd ?? "")
  if (Number.isFinite(windowEnd) && windowEnd <= end) return new Date(windowEnd)
  // State from before windowEnd existed: the old code claimed the day and counted the
  // 24 hours before that moment, which is when this row was last written. Continue from
  // there however long ago it was, like any other window.
  const legacyEnd = savedAt?.getTime() ?? NaN
  if (!state.windowEnd && state.lastSentDay && Number.isFinite(legacyEnd) && legacyEnd < end) return new Date(legacyEnd)
  return new Date(fallback)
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
