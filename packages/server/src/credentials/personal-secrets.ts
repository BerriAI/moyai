import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"

export class PersonalSecrets {
  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly box: SecretBox) {}

  async read(userId: string) {
    const key = `user-secrets:${userId}`
    return this.box.open<Record<string, string>>(key, await this.store.getGatewayGrant(key)) ?? {}
  }

  async change(userId: string, name: string, value: string | null) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    const key = `user-secrets:${userId}`
    await this.store.updateGatewayGrant(key, async raw => {
      const saved = this.box.open<Record<string, string>>(key, raw) ?? {}
      if (value === null) delete saved[name]
      else Object.defineProperty(saved, name, { value, enumerable: true, configurable: true, writable: true })
      return Object.keys(saved).length ? this.box.seal(key, saved) : null
    })
  }
}
