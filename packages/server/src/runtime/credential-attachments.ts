import type { Credential, CredentialRequest, Session } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { scoped, unavailable } from "../gateway/credentials.js"
import { SecretBox } from "../workspace/messages.js"

const prefix = "credentials:session:"
const day = 24 * 60 * 60 * 1000
export type Attachment = Pick<Credential, "id" | "temporary" | "use" | "target">
interface Attachments {
  user: string
  attached: Attachment[]
  request?: CredentialRequest
  grants: { id: string; credential: string; run: string; expires: number }[]
  lastActive: number
  removing: string[]
  ending?: boolean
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
      return state.attached.length || state.request || state.ending || state.removing.length ? this.box.seal(key, state) : null
    })
    return result!
  }

  // Record the revocation first. A gateway outage leaves a durable retry but no usable reference.
  async revoke(session: string, user: string, id?: string) {
    await this.change(session, user, async state => {
      if (id) {
        if (state.attached.some(item => item.id === id && item.temporary)) state.removing.push(id)
        state.attached = state.attached.filter(item => item.id !== id)
      } else {
        state.ending = true
        state.attached = []
        delete state.request
      }
      state.grants = id ? state.grants.filter(grant => grant.credential !== id) : []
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
        if (!current || !supportsCredentials(current) || Date.now() - Math.max(state.lastActive, Date.parse(current.lastActiveAt)) >= day) {
          await this.revoke(session, state.user)
        } else if (state.ending || state.removing.length) {
          await this.flush(session, state.user)
        } else if (state.request || Date.parse(current.lastActiveAt) > state.lastActive) {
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
