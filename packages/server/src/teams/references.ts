import type { ConversationRef } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import type { SecretBox } from "../workspace/messages.js"

/**
 * Bot Framework replies go to the regional service URL that delivered the
 * conversation's last activity. Keep it per conversation so replies after a
 * restart, or from another replica, reach the right region.
 */
export class TeamsReferences {
  private readonly cache = new Map<string, string>()

  constructor(private readonly store: Store, private readonly box: SecretBox) {}

  private key(ref: Pick<ConversationRef, "installation" | "conversation">) {
    return `teams:reference:${ref.installation}:${ref.conversation}`
  }

  async remember(ref: ConversationRef, serviceUrl: string) {
    const key = this.key(ref)
    if (this.cache.get(key) === serviceUrl) return
    await this.store.updateGatewayGrant(key, async raw =>
      this.box.open<{ serviceUrl: string }>(key, raw)?.serviceUrl === serviceUrl ? raw : this.box.seal(key, { serviceUrl }))
    this.cache.set(key, serviceUrl)
  }

  async serviceUrl(ref: ConversationRef): Promise<string | undefined> {
    const key = this.key(ref)
    const cached = this.cache.get(key)
    if (cached) return cached
    const stored = this.box.open<{ serviceUrl: string }>(key, await this.store.getGatewayGrant(key))?.serviceUrl
    if (stored) this.cache.set(key, stored)
    return stored
  }
}
