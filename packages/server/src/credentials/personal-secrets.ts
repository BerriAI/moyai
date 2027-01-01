import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"

export const botSecretsKey = (botId: string) => `bot-secrets:${botId}`

/** An encrypted list of named secrets per person or per bot, bound to the key it is saved under. */
export class SecretLists {
  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly box: SecretBox,
    private readonly keyOf: (id: string) => string) {}

  async read(id: string) {
    const key = this.keyOf(id)
    return this.box.open<Record<string, string>>(key, await this.store.getGatewayGrant(key)) ?? {}
  }

  async change(id: string, name: string, value: string | null, store = this.store) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    const key = this.keyOf(id)
    await store.updateGatewayGrant(key, async raw => {
      const saved = this.box.open<Record<string, string>>(key, raw) ?? {}
      if (value === null) delete saved[name]
      else Object.defineProperty(saved, name, { value, enumerable: true, configurable: true, writable: true })
      return Object.keys(saved).length ? this.box.seal(key, saved) : null
    })
  }
}
