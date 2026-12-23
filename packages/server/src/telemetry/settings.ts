import type { Store } from "../db/store.js"

/** Admin toggle in Settings > Security & privacy > Telemetry. Missing means on. */
export const TELEMETRY_SETTINGS_KEY = "telemetry"

export async function readTelemetryEnabled(store: Pick<Store, "getSetting">): Promise<boolean> {
  return (await store.getSetting(TELEMETRY_SETTINGS_KEY))?.value.enabled !== false
}

export async function writeTelemetryEnabled(store: Pick<Store, "putSetting">, enabled: boolean): Promise<void> {
  await store.putSetting(TELEMETRY_SETTINGS_KEY, { enabled })
}
