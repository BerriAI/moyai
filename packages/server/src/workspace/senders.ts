import { createHash } from "node:crypto"
import type { Store } from "../db/store.js"
import type { SecretBox } from "./messages.js"

export interface LinkedAccount {
  userId: string
  teamId: string | null
  revision?: string
  /** Stable directory key across team changes. Older links use the recorded sign-in ID. */
  directoryId?: string
}

export interface SenderAuthorization {
  displayName?: string
  scopes: string[]
  accessToken: string
  refreshToken?: string
  expiresAt?: number
}

export interface SenderLink {
  linkId?: string
  code?: string
  expires?: number
  account?: LinkedAccount
  allowTools?: boolean
  authorization?: SenderAuthorization
  profileLink?: { nonce: string; expiresAt: number }
}

export interface LinkedSender extends SenderLink {
  senderId: string
  account: LinkedAccount
  linkId: string
}

/** Keep the authorization and the sender it belongs to in one encrypted, revocable record. */
export class SenderLinks {
  constructor(
    private readonly channel: string,
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly revoke?: (authorization: SenderAuthorization) => Promise<void>,
  ) {}

  private prefix(installation: string) {
    return `${this.channel}:sender:${installation}:`
  }

  private decode(key: string, raw: string | null) {
    const link = this.box.open<SenderLink>(key, raw)
    // Links saved before IDs were introduced keep the same identity until relinked.
    if (link?.account && !link.linkId && raw) link.linkId = createHash("sha256").update(raw).digest("hex")
    return link
  }

  async find(installation: string, actor: Pick<LinkedAccount, "userId" | "teamId">, senderId?: string) {
    const prefix = this.prefix(installation)
    const key = prefix + senderId
    const rows = senderId === undefined
      ? await this.store.listGatewayGrants(prefix)
      : [{ key, encrypted: await this.store.getGatewayGrant(key) }]
    const matches: LinkedSender[] = []
    for (const { key, encrypted } of rows) {
      const link = this.decode(key, encrypted)
      if (!link?.account || !link.linkId || link.account.userId !== actor.userId || link.account.teamId !== actor.teamId) continue
      matches.push({ ...link, senderId: key.slice(prefix.length), account: link.account, linkId: link.linkId })
    }
    return matches
  }

  async update(
    installation: string, senderId: string,
    change: (current: SenderLink | null) => Promise<SenderLink | null>,
  ) {
    const key = this.prefix(installation) + senderId
    let removed: SenderAuthorization | undefined
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.decode(key, raw)
      const next = await change(current)
      if (next === current) return raw
      if (current?.authorization && !next?.authorization) removed = current.authorization
      return next ? this.box.seal(key, next) : null
    })
    // Invalidate locally first, even if the provider is unavailable.
    if (removed) await this.revoke?.(removed).catch(() => {})
  }

  async disconnect(installation: string) {
    const prefix = this.prefix(installation)
    for (const { key } of await this.store.listGatewayGrants(prefix)) {
      await this.store.updateGatewayGrant(key, async () => null)
    }
  }
}
