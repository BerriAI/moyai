import { randomUUID } from "node:crypto"
import type { CredentialQuestion, CredentialRequest, CredentialService, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { unavailable, type ScopedCredentials } from "../gateway/credentials.js"
import { SecretBox } from "../workspace/messages.js"
import type { SandboxProvider } from "./opensandbox.js"

const prefix = "credentials:session:"

interface Attachment {
  id: string
  target: string
  resource?: string
  temporary: boolean
}
interface Attachments {
  attached: Attachment[]
  request?: CredentialRequest
  /** The owner removed or skipped these. A saved value never attaches itself again, and the same run does not ask twice. */
  declined: { target: string; run?: string }[]
  /** The running turn is not the owner's own, so the sandbox holds nothing until the owner's next turn. */
  withheld?: true
}
type Attach = { request?: string; resource?: string } &
  ({ id: string } | { name: string; target: string; value: string; temporary: boolean; team?: string; organization?: boolean })

export function supportsCredentials(session: Session) {
  return !session.parentSessionId && !session.botId && !session.taskKey && !session.automationId && session.status !== "archived"
}

function checkResource(targets: CredentialService[], target: string, resource?: string) {
  const service = targets.find(item => item.id === target)
  if (!service) unavailable(403, "This service is not registered.")
  if (service.path.includes("{id}") !== !!resource) unavailable(400, "Choose a valid resource for this operation.")
}

// Moyai keeps which credentials a session uses and the question waiting for its owner. Values stay in LiteLLM.
export class SessionCredentials {
  private readonly box: SecretBox
  constructor(private readonly store: Store, readonly gateway: ScopedCredentials, secret: string, private readonly sandboxes: SandboxProvider) {
    this.box = new SecretBox(secret, "moyai-session-credentials-v1")
  }

  async read(sessionId: string): Promise<Attachments> {
    const key = prefix + sessionId
    return this.box.open<Attachments>(key, await this.store.getGatewayGrant(key)) ?? { attached: [], declined: [] }
  }

  // One change at a time per session. LiteLLM is told first, then the sandbox is updated and the state saved under the
  // session's lock, so a failed update leaves the saved state as it was. Signing in to LiteLLM reads the database, which
  // must not happen while the lock holds a connection, so a change that lost to another one starts over instead.
  private async change<T>(session: Session, fn: (state: Attachments) => T, resync = false): Promise<T> {
    const key = prefix + session.id
    let told = false
    for (;;) {
      const seen = await this.store.getGatewayGrant(key)
      // Read after the state, never taken from the caller: a turn that binds a sandbox and saves from here on fails the check below.
      const sandbox = (await this.store.getSession(session.id))?.sandboxId
      const state = this.box.open<Attachments>(key, seen) ?? { attached: [], declined: [] }
      const usable = () => JSON.stringify(state.withheld ? [] : state.attached.map(({ id, resource }) => ({ id, resource })))
      const before = usable()
      const result = fn(state)
      const update: (() => Promise<void>) | undefined = sandbox && (told || usable() !== before || (resync && state.attached.length))
        ? await this.grant(session.userId, sandbox, session.id, JSON.parse(usable())) : undefined
      told ||= !!update
      let saved = false
      await this.store.updateGatewayGrant(key, async data => {
        if (data !== seen) return data
        await update?.()
        saved = true
        return state.attached.length || state.request || state.declined.length || state.withheld ? this.box.seal(key, state) : null
      })
      if (saved) return result
    }
  }

  /** Lets the sandbox use these in LiteLLM, and nothing else. Returns the matching sandbox update. */
  private async grant(userId: string, sandbox: string, session: string, credentials: { id: string; resource?: string }[]) {
    const { resolver, rules } = await this.gateway.grant(userId, sandbox, session, credentials)
    const sync = this.sandboxes.syncCredentials?.bind(this.sandboxes)
    if (!sync || (rules.length && !resolver)) unavailable(503, "Credentials are not set up on this deployment.")
    return () => sync(sandbox, resolver ?? "", rules)
  }

  private async discard(session: Session, items: Attachment[]) {
    for (const item of items) {
      if (item.temporary) await this.gateway.remove(session.userId, item.id).catch(() => console.warn("A session credential will expire instead of being deleted now"))
    }
  }

  /** Called as the owner's own turn starts. Returns the services the agent may ask for. */
  async begin(session: Session, runId: string) {
    const state = await this.read(session.id)
    const { resolver, targets, credentials } = await this.gateway.list(session.userId, session.id)
    if (!resolver || !targets.length) return
    const gone = state.attached.filter(item => !credentials.some(credential => credential.id === item.id))
    if (state.attached.length || state.request || state.withheld) {
      await this.change(session, latest => {
        if (latest.request?.run !== runId) delete latest.request
        latest.attached = latest.attached.filter(item => !gone.some(old => old.id === item.id))
        delete latest.withheld
      }, true)
    }
    return targets
  }

  /**
   * Called as any other turn starts in the session: someone else's message, a scheduled wake, a task result.
   * The sandbox itself is emptied every time, whatever the saved state says, since an update can reach it without being saved.
   */
  async withhold(session: Session) {
    const key = prefix + session.id
    await this.store.updateGatewayGrant(key, async data => {
      const state = this.box.open<Attachments>(key, data) ?? { attached: [], declined: [] }
      if (session.sandboxId) await this.sandboxes.syncCredentials?.(session.sandboxId, "", [])
      return state.withheld ? data : this.box.seal(key, { ...state, withheld: true })
    })
  }

  /** The agent asks for a service. An attached or single saved match is ready at once. Otherwise the owner decides. */
  async request(session: Session, runId: string, input: CredentialQuestion) {
    const { targets, credentials } = await this.gateway.list(session.userId, session.id)
    checkResource(targets, input.target, input.resource)
    const usable = credentials.filter(item => item.target === input.target)
    return this.change(session, state => {
      const current = state.attached.find(item => item.target === input.target)
      const declined = state.declined.filter(item => item.target === input.target)
      const saved = usable.filter(item => !item.expires)
      const chosen = usable.find(item => item.id === current?.id) ?? (!declined.length && saved.length === 1 ? saved[0] : undefined)
      state.attached = state.attached.filter(item => item !== current)
      if (chosen) {
        state.attached.push({ id: chosen.id, target: input.target, resource: input.resource, temporary: !!chosen.expires })
        return "ready" as const
      }
      if (declined.some(item => item.run === runId)) return "skipped" as const
      state.request = { ...input, run: runId, id: state.request?.target === input.target ? state.request.id : randomUUID() }
      return "pending" as const
    }, true)
  }

  async skip(session: Session, request: string) {
    await this.change(session, state => {
      const pending = state.request
      if (pending?.id !== request) unavailable(409, "This request has ended.")
      state.declined.push({ target: pending.target, run: pending.run })
      delete state.request
    })
  }

  /** The owner attaches a saved credential or adds a new one. Returns the question this answered. */
  async attach(session: Session, input: Attach) {
    const pending = (await this.read(session.id)).request
    if (input.request && pending?.id !== input.request) unavailable(409, "This request has ended.")
    const answered = input.request ? pending : undefined
    const { targets, credentials, organizations } = await this.gateway.list(session.userId, session.id)
    const saved = "id" in input ? credentials.find(item => item.id === input.id && !item.expires) : undefined
    const target = "id" in input ? saved?.target : input.target
    if (!target) unavailable(404, "This credential is no longer available.")
    if (answered && answered.target !== target) unavailable(409, "Choose a credential for the requested service.")
    const resource = answered ? answered.resource : input.resource
    checkResource(targets, target, resource)
    const temporary = "name" in input && input.temporary
    const id = "name" in input ? (await this.gateway.create(session.userId, {
      name: input.name, target, value: input.value, ...(temporary ? { session_id: session.id }
        : input.organization ? { organization_id: organizations[0] ?? unavailable() } : input.team && { team_id: input.team }),
    })).id : input.id
    // A question that ended while LiteLLM was answering is refused after the change, which by then has told LiteLLM what is saved.
    const replaced = await this.change(session, state => {
      if (answered && state.request?.id !== answered.id) return
      const previous = state.attached.filter(item => item.target === target && item.id !== id)
      state.attached = [...state.attached.filter(item => item.target !== target), { id, target, resource, temporary }]
      state.declined = state.declined.filter(item => item.target !== target)
      if (state.request?.target === target) delete state.request
      return previous
    }).then(previous => previous ?? unavailable(409, "This request has ended.")).catch(async error => {
      if ("name" in input) await this.gateway.remove(session.userId, id).catch(() => undefined)
      throw error
    })
    await this.discard(session, replaced)
    return { target, answered }
  }

  /** The owner removes one credential, or all of them, from the session. */
  async detach(session: Session, credential?: string) {
    const removed = await this.change(session, state => {
      const gone = state.attached.filter(item => !credential || item.id === credential)
      state.attached = state.attached.filter(item => !gone.includes(item))
      state.declined.push(...gone.map(item => ({ target: item.target })))
      if (gone.some(item => item.target === state.request?.target)) delete state.request
      return gone
    })
    await this.discard(session, removed)
  }

  /** A deleted session keeps nothing. LiteLLM also expires a session-only value after 24 hours without use. */
  async clear(session: Session) {
    const key = prefix + session.id
    let attached: Attachment[] = []
    await this.store.updateGatewayGrant(key, async data => {
      attached = this.box.open<Attachments>(key, data)?.attached ?? []
      return null
    })
    await this.discard(session, attached)
  }
}
