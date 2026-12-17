import type { Store } from "../db/store.js"
import type { SecretBox } from "../workspace/messages.js"
import type { SlackRequest } from "./inbox.js"

interface PendingMention {
  request: SlackRequest
  expiresAt: number
}

type PendingMentions = Record<string, PendingMention>

export const pendingMentionTtlMs = 60 * 60_000
const prefix = "slack:pending-mention:"

// An explicit mention from a Slack user without an active sender profile is
// parked here until that person links their account, then started as if it
// had just arrived. Entries are keyed by channel and message ts so a
// redelivered event never parks a second copy, and each entry expires after
// pendingMentionTtlMs so a stale request never starts a run.
export class SlackPendingMentions {
  constructor(private readonly store: Store, private readonly box: SecretBox) {}

  private key(installation: string, senderId: string) {
    return `${prefix}${installation}:${senderId}`
  }

  async save(request: SlackRequest, store = this.store) {
    const key = this.key(request.installation, request.userId)
    await store.updateGatewayGrant(key, async raw => {
      const entries = this.active(key, raw)
      const id = `${request.channel}:${request.ts}`
      entries[id] ??= { request, expiresAt: Date.now() + pendingMentionTtlMs }
      return this.box.seal(key, entries)
    })
  }

  /** A deleted or edited mention must not start a run after the sender links. */
  async remove(installation: string, senderId: string, channel: string, ts: string) {
    const key = this.key(installation, senderId)
    await this.store.updateGatewayGrant(key, async raw => {
      if (!raw) return raw
      const entries = this.active(key, raw)
      delete entries[`${channel}:${ts}`]
      return Object.keys(entries).length ? this.box.seal(key, entries) : null
    })
  }

  async list(installation: string, senderId: string): Promise<SlackRequest[]> {
    const key = this.key(installation, senderId)
    return Object.values(this.active(key, await this.store.getGatewayGrant(key)))
      .map(entry => entry.request).sort((a, b) => Number(a.ts) - Number(b.ts))
  }

  async take(request: SlackRequest, tx: Store) {
    const key = this.key(request.installation, request.userId)
    let expiresAt: number | undefined
    await tx.updateGatewayGrant(key, async raw => {
      if (!raw) return raw
      const entries = this.active(key, raw)
      const id = `${request.channel}:${request.ts}`
      expiresAt = entries[id]?.expiresAt
      delete entries[id]
      return Object.keys(entries).length ? this.box.seal(key, entries) : null
    })
    return expiresAt
  }

  async prune(installation: string, senderId: string) {
    const key = this.key(installation, senderId)
    await this.store.updateGatewayGrant(key, async raw => {
      const all = this.box.open<PendingMentions>(key, raw) ?? {}
      const entries = this.active(key, raw)
      if (!Object.keys(entries).length) return null
      return Object.keys(all).length === Object.keys(entries).length ? raw : this.box.seal(key, entries)
    })
  }

  async senders(installation: string) {
    const scope = this.key(installation, "")
    return (await this.store.listGatewayGrants(scope)).map(({ key }) => key.slice(scope.length))
  }

  private active(key: string, raw: string | null): PendingMentions {
    const now = Date.now()
    return Object.fromEntries(Object.entries(this.box.open<PendingMentions>(key, raw) ?? {})
      .filter(([, entry]) => entry.expiresAt > now))
  }
}
