import { detectSecretType, type SavedSecret, type SecretSettings } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"

const valuesKey = (userId: string) => `user-secrets:${userId}`
// Kept apart from the values so an older replica can still read those during a rollout.
const settingsKey = (userId: string) => `user-secret-settings:${userId}`

function set<T>(record: Record<string, T>, name: string, value: T) {
  Object.defineProperty(record, name, { value, enumerable: true, configurable: true, writable: true })
}

export class PersonalSecrets {
  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly box: SecretBox) {}

  private open<T>(key: string, raw: string | null) {
    return this.box.open<Record<string, T>>(key, raw) ?? {}
  }

  async read(userId: string) {
    const key = valuesKey(userId)
    return this.open<string>(key, await this.store.getGatewayGrant(key))
  }

  /** Values with the type and hosts that decide how each one reaches a turn. */
  async list(userId: string): Promise<(SavedSecret & { value: string })[]> {
    let values: Record<string, string> = {}
    let settings: Record<string, SecretSettings> = {}
    // Take both locks in the order changes do, so no value is paired with another value's type.
    // The nested call shares the transaction's connection. A plain read would need a second one from the pool.
    await this.store.updateGatewayGrant(valuesKey(userId), async (raw, store) => {
      await store.updateGatewayGrant(settingsKey(userId), async current => {
        values = this.open(valuesKey(userId), raw)
        settings = this.open(settingsKey(userId), current)
        return current
      })
      return raw
    })
    return Object.entries(values).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => {
      const saved = Object.hasOwn(settings, name) ? settings[name] : undefined
      return { name, value, type: saved?.type ?? detectSecretType(name, value), hosts: saved?.hosts ?? [] }
    })
  }

  /** Saves a value (null removes it), its settings, or both. Returns false when there is no value to configure. */
  async change(userId: string, name: string, value: string | null | undefined, settings?: SecretSettings) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    let found = true
    await this.store.updateGatewayGrant(valuesKey(userId), async (raw, store) => {
      const saved = this.open<string>(valuesKey(userId), raw)
      if (value === undefined && !Object.hasOwn(saved, name)) {
        found = false
        return raw
      }
      if (settings || value === null) {
        const key = settingsKey(userId)
        await store.updateGatewayGrant(key, async current => {
          const all = this.open<SecretSettings>(key, current)
          if (value === null) delete all[name]
          else set(all, name, { ...(Object.hasOwn(all, name) ? all[name] : {}), ...settings })
          return Object.keys(all).length ? this.box.seal(key, all) : null
        })
      }
      if (value === undefined) return raw
      if (value === null) delete saved[name]
      else set(saved, name, value)
      return Object.keys(saved).length ? this.box.seal(valuesKey(userId), saved) : null
    })
    return found
  }
}
