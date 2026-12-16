import { randomUUID } from "node:crypto"
import type { Store } from "../db/store.js"
import type { SecretBox } from "../workspace/messages.js"
import type { SlackClick } from "./profiles.js"

interface InteractionQueue {
  pending: SlackClick[]
  lease?: { owner: string; until: number }
}

const prefix = "slack:pending-interactions:"
const leaseMs = 60_000

export class SlackInteractions {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly signal: AbortSignal,
    private readonly apply: (installation: string, click: SlackClick) => Promise<(() => Promise<void>) | undefined>,
  ) {}

  async receive(installation: string, click: SlackClick) {
    const key = `${prefix}${installation}:${click.channel}:${click.threadTs}:${click.userId}`
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (!await tx.recordWebhookDelivery(`${installation}:${click.deliveryKey}`, "slack")) return raw
      const queue = this.box.open<InteractionQueue>(key, raw) ?? { pending: [] }
      queue.pending.push(click)
      return this.box.seal(key, queue)
    })
    return key
  }

  async process(key: string) {
    if (this.signal.aborted) return
    const owner = randomUUID()
    const installation = key.slice(prefix.length).split(":", 1)[0]
    let click: SlackClick | undefined
    await this.store.updateGatewayGrant(key, async raw => {
      const queue = this.box.open<InteractionQueue>(key, raw)
      if (!queue?.pending.length || (queue.lease && queue.lease.until > Date.now())) return raw
      click = queue.pending[0]
      queue.lease = { owner, until: Date.now() + leaseMs }
      return this.box.seal(key, queue)
    })
    if (!click) return
    const update = (change: (queue: InteractionQueue) => boolean) => this.store.updateGatewayGrant(key, async raw => {
      const queue = this.box.open<InteractionQueue>(key, raw)
      if (queue?.lease?.owner !== owner || !change(queue)) return raw
      return queue.pending.length ? this.box.seal(key, queue) : null
    })
    let owned = true
    const heartbeat = setInterval(() => {
      void update(queue => {
        queue.lease!.until = Date.now() + leaseMs
        return true
      }).catch(() => {})
    }, leaseMs / 3).unref()
    try {
      while (click && owned && !this.signal.aborted) {
        const confirm = await this.apply(installation, click)
        click = undefined
        owned = false
        await update(queue => {
          owned = true
          queue.pending.shift()
          click = queue.pending[0]
          return true
        })
        if (owned && confirm) void Promise.resolve().then(confirm).catch(() => {
          console.warn("Slack interaction confirmation failed")
        })
      }
    } finally {
      clearInterval(heartbeat)
      await update(queue => {
        delete queue.lease
        return true
      })
    }
  }

  async recover() {
    for (const { key } of await this.store.listGatewayGrants(prefix)) {
      await this.process(key).catch(() => console.warn("Slack interaction handling failed"))
    }
  }
}
