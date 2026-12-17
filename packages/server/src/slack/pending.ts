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

  async save(request: SlackRequest) {
    const key = this.key(request.installation, request.userId)
    await this.store.updateGatewayGrant(key, async raw => {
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

  /** Atomically claims the sender's unexpired pending mentions, oldest first. */
  async take(installation: string, senderId: string): Promise<SlackRequest[]> {
    const key = this.key(installation, senderId)
    let requests: SlackRequest[] = []
    await this.store.updateGatewayGrant(key, async raw => {
      requests = Object.values(this.active(key, raw)).map(entry => entry.request)
      return null
    })
    return requests.sort((a, b) => Number(a.ts) - Number(b.ts))
  }

  private active(key: string, raw: string | null): PendingMentions {
    const now = Date.now()
    return Object.fromEntries(Object.entries(this.box.open<PendingMentions>(key, raw) ?? {})
      .filter(([, entry]) => entry.expiresAt > now))
  }
}
