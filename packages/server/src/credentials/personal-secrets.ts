import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"

type HostedSecret = { host: string; value: string }

export class PersonalSecrets {
  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly box: SecretBox) {}

  /** The secrets the agent gets as real values. */
  async read(userId: string) {
    return this.open<string>(`user-secrets:${userId}`)
  }

  /** The secrets the runner keeps and sends only to their host. */
  async readHosted(userId: string) {
    return this.open<HostedSecret>(`user-hosted-secrets:${userId}`)
  }

  async list(userId: string) {
    const [plain, hosted] = await Promise.all([this.read(userId), this.readHosted(userId)])
    return {
      names: [...new Set([...Object.keys(plain), ...Object.keys(hosted)])].sort(),
      hosts: Object.fromEntries(Object.entries(hosted).map(([name, { host }]) => [name, host])),
    }
  }

  async change(userId: string, name: string, value: string | null, host?: string) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    // Two records, so that a server from before hosts never hands the agent a value meant for the relay.
    const plain = () => this.save(`user-secrets:${userId}`, name, host ? null : value)
    const hosted = () => this.save(`user-hosted-secrets:${userId}`, name, host && value !== null ? { host, value } : null)
    // Save before removing, so that a failure in between never loses the secret.
    for (const step of host ? [hosted, plain] : [plain, hosted]) await step()
  }

  private async open<T>(key: string) {
    return this.box.open<Record<string, T>>(key, await this.store.getGatewayGrant(key)) ?? {}
  }

  private async save<T>(key: string, name: string, value: T | null) {
    await this.store.updateGatewayGrant(key, async raw => {
      const saved = this.box.open<Record<string, T>>(key, raw) ?? {}
      if (value === null) delete saved[name]
      else Object.defineProperty(saved, name, { value, enumerable: true, configurable: true, writable: true })
      return Object.keys(saved).length ? this.box.seal(key, saved) : null
    })
  }
}
