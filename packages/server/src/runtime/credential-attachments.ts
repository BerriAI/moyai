import type { Credential, CredentialRequest, Session } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { scoped, unavailable } from "../gateway/credentials.js"
import { SecretBox } from "../workspace/messages.js"

const prefix = "credentials:session:"
const day = 24 * 60 * 60 * 1000
export type Attachment = Pick<Credential, "id" | "temporary" | "use" | "target">
type Destination = Pick<Attachment, "use" | "target">
interface Attachments {
  user: string
  attached: Attachment[]
  detached?: Destination[]
  request?: CredentialRequest
  grants: { id: string; credential: string; run: string; expires: number }[]
  lastActive: number
  removing: string[]
  ending?: boolean
}

export function sameDestination(a: Destination, b: Destination) {
  return a.use === b.use && a.target === b.target
}

function discard(state: Attachments, item: Attachment) {
  if (item.temporary) state.removing.push(item.id)
  state.attached = state.attached.filter(entry => entry.id !== item.id)
  state.grants = state.grants.filter(grant => grant.credential !== item.id)
}

export function attachCredential(state: Attachments, item: Attachment) {
  const stale = state.attached.find(entry => sameDestination(entry, item))
  if (stale) discard(state, stale)
  state.detached = state.detached?.filter(entry => !sameDestination(entry, item))
  state.attached.push({ id: item.id, target: item.target, use: item.use, temporary: item.temporary })
  state.lastActive = Date.now()
}

// Only the gateway's current authorized metadata is eligible for reuse.
export function resolveCredential(state: Attachments, destination: Destination, eligible: Attachment[]) {
  const matches = eligible.filter(item => sameDestination(item, destination))
  const current = state.attached.find(item => sameDestination(item, destination))
  if (current) {
    if (matches.some(item => item.id === current.id)) return current
    discard(state, current)
  }
  if (state.detached?.some(entry => sameDestination(entry, destination))) return
  const saved = matches.filter(item => !item.temporary)
  if (saved.length === 1) return saved[0]
}

export function supportsCredentials(session: Session) {
  return !session.parentSessionId && !session.botId && !session.taskKey && !session.automationId && session.status !== "archived"
}

export class SessionCredentials {
  private readonly box: SecretBox
  constructor(private readonly store: Store, private readonly settings: NonNullable<AppConfig["credentials"]>, secret: string) {
    this.box = new SecretBox(secret, "moyai-session-credentials-v1")
  }

  read(sessionId: string) {
    const key = prefix + sessionId
    return this.store.getGatewayGrant(key).then(data => this.box.open<Attachments>(key, data))
  }

  async change<T>(sessionId: string, user: string, fn: (state: Attachments, tx: Store) => Promise<T>): Promise<T> {
    const key = prefix + sessionId
    let result: T
    await this.store.updateGatewayGrant(key, async (data, tx) => {
      const previous = this.box.open<Attachments>(key, data)
      if (data && (!previous || previous.user !== user)) unavailable()
      const state: Attachments = previous ?? { user, attached: [], grants: [], lastActive: Date.now(), removing: [] }
      if (state.request && state.request.deadline <= Date.now()) delete state.request
      state.grants = state.grants.filter(grant => grant.expires > Date.now())
      result = await fn(state, tx)
      return state.attached.length || state.detached?.length || state.request || state.ending || state.removing.length
        ? this.box.seal(key, state) : null
    })
    return result!
  }

  // Record the revocation first. A gateway outage leaves a durable retry but no usable reference.
  async revoke(session: string, user: string, reason: "end" | "idle" | { remove: string | undefined } = "end") {
    await this.change(session, user, async state => {
      // A user removal blocks automatic fallback to any saved value for this destination.
      if (typeof reason === "object") {
        const removed = state.attached.filter(item => !reason.remove || item.id === reason.remove)
        state.detached ??= []
        for (const { use, target } of removed) state.detached.push({ use, target })
        if (reason.remove) {
          if (removed[0]) discard(state, removed[0])
          return
        }
      }
      if (reason === "end") delete state.detached
      state.ending = true
      state.attached = []
      state.grants = []
      delete state.request
    })
    await this.flush(session, user)
  }

  private async flush(session: string, user: string) {
    await this.change(session, user, async state => {
      if (state.ending) {
        await scoped(this.settings, { user, session }, { action: "end" })
        state.ending = false
      } else {
        for (const credential of state.removing) {
          await scoped(this.settings, { user, session, credential }, { action: "remove" })
        }
      }
      state.removing = []
    })
  }

  async sweep() {
    for (const { key, encrypted } of await this.store.listGatewayGrants(prefix)) {
      const state = this.box.open<Attachments>(key, encrypted)
      if (!state) continue
      const session = key.slice(prefix.length)
      try {
        const current = await this.store.getSession(session)
        if (!current || !supportsCredentials(current)) {
          await this.revoke(session, state.user)
        } else if (state.ending || state.removing.length) {
          await this.flush(session, state.user)
        } else if (state.attached.length && Date.now() - Math.max(state.lastActive, Date.parse(current.lastActiveAt)) >= day) {
          await this.revoke(session, state.user, "idle")
        } else if (state.request || (state.attached.length && Date.parse(current.lastActiveAt) > state.lastActive)) {
          await this.change(session, state.user, async (latest, tx) => {
            if (latest.request && (await tx.getRun(latest.request.run))?.status !== "running") delete latest.request
            const active = Date.parse(current.lastActiveAt)
            if (latest.attached.length && active > latest.lastActive) {
              await scoped(this.settings, { user: state.user, session }, { action: "renew" })
              latest.lastActive = active
            }
          })
        }
      } catch {
        console.warn("Credential cleanup deferred until the next sweep")
      }
    }
  }
}
