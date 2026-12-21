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
const WRITE_INTERVAL_MS = 15 * 60_000
const lastWrite = new WeakMap<object, Map<GatewayProduct, number>>()

/** Notes that this deployment used a LiteLLM product. Never throws and never blocks the request. */
export function recordGatewayUse(store: Pick<Store, "putSetting">, product: GatewayProduct, now = Date.now()): void {
  let writes = lastWrite.get(store)
  if (!writes) lastWrite.set(store, writes = new Map())
  if (now - (writes.get(product) ?? -Infinity) < WRITE_INTERVAL_MS) return
  writes.set(product, now)
  store.putSetting(USAGE_KEYS[product], { at: new Date(now).toISOString() }).catch(() => writes.delete(product))
}
