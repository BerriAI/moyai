import { randomUUID } from "node:crypto"
import type { Credential, CredentialRequest, CredentialService, Run, Session } from "@moyai/shared"
import type { CredentialGateway } from "../gateway/credentials.js"
import type { Store } from "../db/store.js"
import type { SandboxProvider } from "./opensandbox.js"
import type { ExchangeRule } from "./credential-vault.js"
import { principal, scoped, services, unavailable } from "../gateway/credentials.js"
import { SecretBox } from "../workspace/messages.js"

const prefix = "credentials:session:"
const day = 24 * 60 * 60 * 1000
export type Attachment = Pick<Credential, "id" | "temporary" | "use" | "target">
  & Partial<Pick<Credential, "env" | "policy" | "version">> & { resource?: string; alias?: boolean }
type Destination = Pick<Attachment, "use" | "target" | "env">
interface ActiveGrant extends ExchangeRule {
  credential: string
  sandbox: string
  epoch: number
  version: number
  resource?: string
}

export function rulePath(target: CredentialService, resource?: string) {
  if (!target.path || target.path.includes("{id}") !== !!resource || (resource && !/^\d{1,32}$/.test(resource))) {
    unavailable(400, "Choose a valid resource for this operation.")
  }
  return target.path.replace("{id}", resource ?? "")
}

interface Attachments {
  user: string
  attached: Attachment[]
  detached?: Destination[]
  request?: CredentialRequest
  grants: ActiveGrant[]
  cleanupSandbox?: string
  cleanupHosts?: string[]
  resume?: { id: string; run: string; credential: string; version: number; deadline: number }
  skipped?: Destination
  lastActive: number
  removing: string[]
  ending?: boolean
}

export function sameDestination(a: Destination, b: Destination) {
  return a.use === b.use && a.target === b.target
}

// Egress removal can fail after a successful vault patch. Remember the affected
// hosts until both changes are confirmed, even if the vault is already empty.
function queueCleanup(state: Attachments, grants: ActiveGrant[]) {
  if (!grants.length) return
  state.cleanupSandbox = grants[0].sandbox
  state.cleanupHosts = [...new Set([...(state.cleanupHosts ?? []), ...grants.map(grant => grant.host)])]
}

function discard(state: Attachments, item: Attachment) {
  if (item.temporary) state.removing.push(item.id)
  state.attached = state.attached.filter(entry => entry.id !== item.id)
  if (state.resume?.credential === item.id) delete state.resume
  if (state.request && sameDestination(state.request, item)) delete state.request
  queueCleanup(state, state.grants.filter(grant => grant.credential === item.id))
  state.grants = state.grants.filter(grant => grant.credential !== item.id)
}

export function attachCredential(state: Attachments, item: Attachment) {
  const stale = state.attached.find(entry => sameDestination(entry, item))
  if (stale) discard(state, stale)
  state.detached = state.detached?.filter(entry => !sameDestination(entry, item))
  if (state.skipped && sameDestination(state.skipped, item)) delete state.skipped
  state.attached.push({ id: item.id, target: item.target, use: item.use, temporary: item.temporary,
    policy: item.policy, version: item.version, env: item.env, resource: item.resource, alias: item.alias })
  state.lastActive = Date.now()
}

// Only the gateway's current authorized metadata is eligible for reuse.
export function resolveCredential(state: Attachments, destination: Destination, eligible: Attachment[]) {
  const matches = eligible.filter(item => sameDestination(item, destination))
  const current = state.attached.find(item => sameDestination(item, destination))
  if (current) {
    const authorized = matches.find(item => item.id === current.id && item.policy === current.policy)
    if (authorized && (!current.alias || current.version === authorized.version)) {
      if (destination.env && current.env !== destination.env) return
      current.version = authorized.version
      return current
    }
    discard(state, current)
    state.detached = [...(state.detached ?? []), { target: destination.target, use: destination.use }]
    return
  }
  if (state.detached?.some(entry => sameDestination(entry, destination))) return
  const saved = matches.filter(item => !item.temporary && (!destination.env || destination.env === item.env))
  if (saved.length === 1) return saved[0]
}

export function supportsCredentials(session: Session) {
  return !session.parentSessionId && !session.botId && !session.taskKey && !session.automationId && session.status !== "archived"
}

export class SessionCredentials {
  private readonly box: SecretBox
  constructor(private readonly store: Store, private readonly settings: CredentialGateway, secret: string,
    private readonly sandboxes?: SandboxProvider) {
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
      if (state.resume && state.resume.deadline <= Date.now()) delete state.resume
      result = await fn(state, tx)
      return state.attached.length || state.detached?.length || state.request || state.ending || state.removing.length || state.cleanupSandbox || state.skipped
        ? this.box.seal(key, state) : null
    })
    return result!
  }

  async activate(session: Session, run: Run, required?: { credential: string; version?: number; resource?: string }, catalog?: Awaited<ReturnType<typeof services>>) {
    if (!session.sandboxId) unavailable()
    const snapshot = await this.read(session.id)
    if (snapshot?.request && snapshot.request.run !== run.id) {
      await this.change(session.id, snapshot.user, async state => {
        if (state.request?.id === snapshot.request?.id) delete state.request
      })
    }
    if (!snapshot?.attached.some(item => item.use === "shell") && !snapshot?.grants.length) {
      if (required) unavailable()
      return
    }
    const actor = await principal(this.store, this.settings, session.userId, session.id, run.id)
    if (session.teamId !== actor.team) unavailable()
    const [{ targets, resolver, gatewayId }, { items, gatewayId: source }] = await Promise.all([catalog ?? services(this.settings, actor), scoped(this.settings, actor, { action: "list" })])
    if (!items || !this.sandboxes?.syncCredentials || source !== gatewayId) unavailable(503)
    const sync = this.sandboxes.syncCredentials.bind(this.sandboxes)
    const sandbox = session.sandboxId
    await this.change(session.id, actor.user, async (state, tx) => {
      const current = await tx.getSession(session.id)
      if (state.ending || current?.sandboxId !== sandbox || current.writerEpoch !== session.writerEpoch ||
          !supportsCredentials(current) || (await tx.getRun(run.id))?.status !== "running") unavailable()
      const grants: ActiveGrant[] = []
      for (const item of state.attached) {
        if (item.use !== "shell") continue
        const target = targets.find(t => t.id === item.target && t.use === item.use && t.policy === item.policy)
        const saved = items.find(i => i.id === item.id && i.policy === item.policy)
        if (!resolver || !target || !saved || (item.alias && item.version !== saved.version)) continue
        item.version = saved.version
        grants.push({ resolver, credential: item.id, version: saved.version, sandbox, run: run.id, epoch: session.writerEpoch,
          resource: item.resource, binding: `binding-${randomUUID()}`, host: target.host, method: target.method,
          path: rulePath(target, item.resource) })
      }
      if (required && !grants.some(grant => grant.credential === required.credential && grant.version === required.version &&
          grant.resource === required.resource)) unavailable()
      const previousHosts = state.grants.filter(grant => grant.sandbox === sandbox).map(grant => grant.host)
      if (state.cleanupSandbox === sandbox) previousHosts.push(...(state.cleanupHosts ?? []))
      await sync(sandbox, grants, previousHosts)
      const latest = await tx.getSession(session.id)
      if (!latest || latest.sandboxId !== sandbox || latest.writerEpoch !== session.writerEpoch ||
          (await tx.getRun(run.id))?.status !== "running") unavailable()
      state.grants = grants
      delete state.cleanupSandbox
      delete state.cleanupHosts
    })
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
      queueCleanup(state, state.grants)
      delete state.resume
      delete state.skipped
      state.ending = true
      state.attached = []
      state.grants = []
      delete state.request
    })
    await this.flush(session, user)
  }

  private async flush(session: string, user: string) {
    await this.change(session, user, async (state, tx) => {
      if (state.ending) {
        await scoped(this.settings, { user, session }, { action: "end" })
        state.ending = false
      } else {
        for (const credential of state.removing) {
          await scoped(this.settings, { user, session, credential }, { action: "remove" })
        }
      }
      state.removing = []
      if (state.cleanupSandbox && (await tx.getSession(session))?.sandboxId === state.cleanupSandbox) {
        if (!this.sandboxes?.syncCredentials) unavailable(503)
        await this.sandboxes.syncCredentials(state.cleanupSandbox, state.grants, state.cleanupHosts)
      }
      delete state.cleanupSandbox
      delete state.cleanupHosts
    })
  }

  async sweep(resume?: (session: string) => Promise<void>) {
    for (const { key, encrypted } of await this.store.listGatewayGrants(prefix)) {
      const state = this.box.open<Attachments>(key, encrypted)
      if (!state) continue
      const session = key.slice(prefix.length)
      try {
        const current = await this.store.getSession(session)
        if (!current || !supportsCredentials(current)) {
          await this.revoke(session, state.user)
        } else if (state.ending || state.removing.length || state.cleanupSandbox) {
          await this.flush(session, state.user)
        } else if (state.attached.length && Date.now() - Math.max(state.lastActive, Date.parse(current.lastActiveAt)) >= day) {
          await this.revoke(session, state.user, "idle")
        } else if (state.request || (state.attached.length && Date.parse(current.lastActiveAt) > state.lastActive)) {
          await this.change(session, state.user, async (latest, tx) => {
            if (latest.request && ["failed", "interrupted"].includes((await tx.getRun(latest.request.run))?.status ?? "failed")) delete latest.request
            const active = Date.parse(current.lastActiveAt)
            if (latest.attached.length && active > latest.lastActive) {
              await scoped(this.settings, { user: state.user, session }, { action: "renew" })
              latest.lastActive = active
            }
          })
        }
        if (state.resume) await resume?.(session)
      } catch {
        console.warn("Credential cleanup deferred until the next sweep")
      }
    }
  }
}
