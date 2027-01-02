import type { Store } from "../db/store.js"

// The server relay is the one place every LiteLLM MCP call and remote skill load passes
// through, so it records "this product was used" here. Only a timestamp is stored:
// no tool, server or skill names.

export type GatewayProduct = "mcp" | "skills"

export const USAGE_KEYS: Record<GatewayProduct, string> = {
  mcp: "telemetry.usage.mcp",
  skills: "telemetry.usage.skills",
}

// At most one write per product per process per interval keeps this off the hot path.
// Uses inside the interval are not dropped: the latest one is written when it ends.
export const USAGE_WRITE_INTERVAL_MS = 15 * 60_000

interface Pending { writtenAt: number; latest: number; timer?: ReturnType<typeof setTimeout> }
const state = new WeakMap<object, Map<GatewayProduct, Pending>>()

type UsageStore = Pick<Store, "withDirectoryLock">

// Replicas share one timestamp, so it only ever moves forward: read and write under the
// store's lock and keep the later value.
function write(store: UsageStore, product: GatewayProduct, entry: Pending, at: number): void {
  entry.writtenAt = at
  const key = USAGE_KEYS[product]
  store.withDirectoryLock(async tx => {
    const saved = Date.parse(String((await tx.getSetting(key))?.value.at ?? ""))
    if (!(saved >= at)) await tx.putSetting(key, { at: new Date(at).toISOString() })
  }).catch(() => { entry.writtenAt = -Infinity })
}

/** Notes that this deployment used a LiteLLM product. Never throws and never blocks the request. */
export function recordGatewayUse(store: UsageStore, product: GatewayProduct, now = Date.now()): void {
  let products = state.get(store)
  if (!products) state.set(store, products = new Map())
  let entry = products.get(product)
  if (!entry) products.set(product, entry = { writtenAt: -Infinity, latest: -Infinity })
  const pending = entry
  if (now - pending.writtenAt >= USAGE_WRITE_INTERVAL_MS) {
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = undefined
    write(store, product, pending, now)
    return
  }
  pending.latest = Math.max(pending.latest, now)
  if (pending.timer) return
  pending.timer = setTimeout(() => {
    pending.timer = undefined
    write(store, product, pending, pending.latest)
  }, Math.max(0, pending.writtenAt + USAGE_WRITE_INTERVAL_MS - now))
  pending.timer.unref?.()
}
