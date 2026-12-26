import { randomUUID } from "node:crypto"
import { Secret, SecretHost, reveal, type RelayedSecret, type Run, type SecretRequest, type SecretSourceGrant, type Session } from "@moyai/shared"
import type { z } from "zod"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"
import { activeCredentialGrant, runPrincipal, type CredentialGrant } from "./grants.js"

export type SecretEntry = { id: string; title: string }
/** With a `host`, the runner keeps the value and sends it only there. Pass on what the manager holds, even if it is no valid host. */
export type FoundSecret = { value: Secret; host?: string }

/** A connected secret manager. Each part of a path is a title or an ID. `undefined` means no unique match. */
export interface SecretReader {
  list(path: string[]): Promise<SecretEntry[] | undefined>
  read(path: string[]): Promise<FoundSecret | undefined>
}

/** What is different about one secret manager. Storage, grants, checks, and delivery are shared. */
export interface SecretSource {
  /** Names the saved connection, its run grants, and its admin route, so it must not change. */
  readonly id: string
  readonly label: string
  /** What each part of a path is called. The agent sees it. */
  readonly levels: readonly string[]
  /** What an admin enters, as the one string to save. */
  readonly credential: z.ZodType<string>
  /** Shown to the admin for a malformed credential, one that can read nothing, and one that is refused. */
  readonly messages: { readonly credential: string; readonly empty: string; readonly failed: string }
  connect(credential: Secret): Promise<SecretReader>
}

// `token` and `vaults` are the names in connections saved before there was a second manager.
type Connection = { id: string; token: string; vaults: string[] }
type Grant = CredentialGrant & { connectionId: string }

export function select<T extends SecretEntry>(entries: T[], name: string) {
  const byId = entries.find(entry => entry.id === name)
  if (byId) return byId
  const matches = entries.filter(entry => entry.title === name)
  if (matches.length !== 1) return
  return matches[0]
}

function page(entries: SecretEntry[], request: { query?: string; offset?: number }) {
  const offset = request.offset ?? 0
  const query = request.query?.toLowerCase()
  const matches = query ? entries.filter(entry => entry.title.toLowerCase().includes(query)) : entries
  const end = offset + 50
  return {
    entries: matches.slice(offset, end).map(({ id, title }) => ({ id, title })),
    nextOffset: matches.length > end ? end : undefined,
  }
}

type LookupResult = { entries: SecretEntry[]; nextOffset?: number } | { value: Secret } | { relayed: RelayedSecret } | { invalidHost: true }

async function lookup(reader: SecretReader, request: SecretRequest): Promise<LookupResult | undefined> {
  if (request.action === "list") {
    const entries = await reader.list(request.path)
    return entries && page(entries, request)
  }
  const found = await reader.read(request.path)
  if (found?.host === undefined) return found && { value: found.value }
  const host = SecretHost.safeParse(found.host)
  // A runner from before hosts expects `value`, so it fails here instead of giving the agent the real one.
  return host.success ? { relayed: { host: host.data, value: found.value } } : { invalidHost: true }
}

class SecretConnection {
  private client?: { id: string; reader: Promise<SecretReader> }
  private readonly key: string
  private readonly grantPurpose: string

  constructor(readonly source: SecretSource, private readonly config: AppConfig, private readonly store: Store, private readonly box: SecretBox) {
    this.key = `organization:${source.id}`
    this.grantPurpose = `${source.id}-turn`
  }

  private async connection() {
    return this.box.open<Connection>(this.key, await this.store.getGatewayGrant(this.key))
  }

  async status() {
    return { vaults: (await this.connection())?.vaults ?? [] }
  }

  async change(token: string | null) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    if (token === null) {
      await this.store.updateGatewayGrant(this.key, async () => null)
      this.client = undefined
      return { vaults: [] }
    }
    const previous = await this.store.getGatewayGrant(this.key)
    const reader = await this.source.connect(new Secret(token))
    const vaults = (await reader.list([]) ?? []).map(entry => entry.title).sort()
    if (!vaults.length) return
    const id = randomUUID()
    const sealed = this.box.seal(this.key, { id, token, vaults } satisfies Connection)
    await this.store.updateGatewayGrant(this.key, async current => {
      if (current !== previous) throw new Error(`The ${this.source.label} connection changed during verification.`)
      return sealed
    })
    this.client = { id, reader: Promise.resolve(reader) }
    return { vaults }
  }

  async forTurn(session: Session, run: Run, userId: string): Promise<SecretSourceGrant | undefined> {
    const connection = await this.connection()
    if (!connection) return
    const grant: Grant = {
      connectionId: connection.id, runId: run.id, userId, sessionId: session.id,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, expires: Date.now() + RUN_CREDENTIAL_TTL_MS,
    }
    const { id, label, levels } = this.source
    return { id, label, levels: [...levels], token: new Secret(this.box.seal(this.grantPurpose, grant)) }
  }

  private async authorized(grant: Grant) {
    const live = await activeCredentialGrant(this.store, grant)
    if (!live || !grant.userId || await runPrincipal(this.store, live.run) !== grant.userId ||
        !await isActiveDirectoryUser(this.store, grant.userId)) return
    const connection = await this.connection()
    return connection?.id === grant.connectionId ? connection : undefined
  }

  async request(token: string, request: SecretRequest) {
    const grant = this.box.open<Grant>(this.grantPurpose, token)
    if (!grant) return
    const connection = await this.authorized(grant)
    if (!connection) return
    if (this.client?.id !== connection.id) {
      const reader = this.source.connect(new Secret(connection.token))
      this.client = { id: connection.id, reader }
      reader.catch(() => {
        if (this.client?.reader === reader) this.client = undefined
      })
    }
    const result = await lookup(await this.client.reader, request)
    // The run can end or the admin can replace the connection during a lookup.
    if (await this.authorized(grant)) return result ?? { missing: true as const }
  }
}

/** The secret managers an admin can connect. To add one, write a `SecretSource` and list it in `CredentialBroker`. */
export class SecretSources {
  readonly all: readonly SecretConnection[]

  constructor(private readonly config: AppConfig, private readonly store: Store, box: SecretBox,
    sources: readonly SecretSource[]) {
    this.all = sources.map(source => new SecretConnection(source, config, store, box))
  }

  get(id: string) {
    return this.all.find(({ source }) => source.id === id)
  }

  async forTurn(session: Session, run: Run): Promise<SecretSourceGrant[]> {
    const userId = await runPrincipal(this.store, run)
    if (!usesDirectory(this.config) || !userId || !session.sandboxId) return []
    const grants = await Promise.all(this.all.map(connection => connection.forTurn(session, run, userId)))
    return grants.filter(grant => grant !== undefined)
  }

  async request(token: string, request: SecretRequest) {
    if (usesDirectory(this.config)) return this.get(request.source)?.request(token, request)
  }
}
