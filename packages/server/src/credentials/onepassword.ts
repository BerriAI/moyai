import { randomUUID } from "node:crypto"
import type { Item, ItemOverview, VaultOverview } from "@1password/sdk"
import { detectSecretType, parseSecretHosts, type OnePasswordList, type OnePasswordRequest, type Run, type SecretType, type Session } from "@moyai/shared"
import type { z } from "zod"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"
import { activeCredentialGrant, humanRunPrincipal, type CredentialGrant } from "./grants.js"
import type { FieldReference, SecretProxy } from "./secret-proxy.js"

const connectionKey = "organization:onepassword"
const grantPurpose = "onepassword-turn"
// 1Password is asked again after this, so a rotated value reaches a running turn.
const FIELD_CACHE_MS = 60_000
type Connection = { id: string; token: string; vaults: string[] }
type Grant = CredentialGrant & { connectionId: string }
type Named = { id: string; title: string }
type Reader = {
  vaults: { list(options: { decryptDetails: true }): Promise<Pick<VaultOverview, "id" | "title">[]> }
  items: {
    list(vaultId: string): Promise<Pick<ItemOverview, "id" | "title" | "state">[]>
    get(vaultId: string, itemId: string): Promise<Pick<Item, "fields"> & Partial<Pick<Item, "category" | "tags">>>
  }
}

async function connect(auth: string): Promise<Reader> {
  const { createClient } = await import("@1password/sdk")
  return createClient({ auth, integrationName: "Moyai", integrationVersion: "v2.0.0" })
}

function select<T extends Named>(entries: T[], name: string) {
  const byId = entries.find(entry => entry.id === name)
  if (byId) return byId
  const matches = entries.filter(entry => entry.title === name)
  if (matches.length !== 1) return
  return matches[0]
}

export type FieldSecret = { value: string; hosts: string[] }
type Lookup = z.infer<typeof OnePasswordRequest>

function page(entries: Named[], request: z.infer<typeof OnePasswordList>) {
  const offset = request.offset ?? 0
  const query = request.query?.toLowerCase()
  const matches = query ? entries.filter(entry => entry.title.toLowerCase().includes(query)) : entries
  const end = offset + 50
  return {
    entries: matches.slice(offset, end).map(({ id, title }) => ({ id, title })),
    nextOffset: matches.length > end ? end : undefined,
  }
}

// Matched as text because the SDK's enums load only when 1Password is connected.
const itemTypes: Record<string, SecretType> = {
  Login: "password", Password: "password", Database: "database", SshKey: "private_key", Server: "password", Router: "password",
}

/** The item's hosts, or undefined when its list is not valid. A mistyped list must not widen the item to every host. */
function allowedHosts(item: Pick<Item, "fields">) {
  const listed = item.fields.find(({ title }) => title.trim().toLowerCase() === "allowed hosts")?.value
  const hosts = parseSecretHosts(listed ?? "")
  return listed !== undefined && !hosts?.length ? undefined : hosts
}

/**
 * Admins configure an item in 1Password itself: an "Allowed hosts" field limits
 * where it can be used, and a tag overrides the type Moyai picks.
 */
export function fieldPolicy(item: Awaited<ReturnType<Reader["items"]["get"]>>, field: { title: string; value: string; fieldType?: string }) {
  const hosts = allowedHosts(item)
  if (!hosts) throw new Error("The item's allowed hosts are invalid.")
  const tags = item.tags ?? []
  const type = itemTypes[item.category ?? ""] ?? detectSecretType(field.title, field.value)
  const placeholder = field.fieldType === "Concealed" && !tags.includes("moyai-real-value") &&
    (type === "token" || tags.includes("moyai-placeholder"))
  return { placeholder, hosts }
}

async function lookup(client: Reader, request: Lookup) {
  const vaults = await client.vaults.list({ decryptDetails: true })
  if (!request.vault) return request.item ? undefined : page(vaults, request)
  const vault = select(vaults, request.vault)
  if (!vault) return
  const items = (await client.items.list(vault.id)).filter(item => item.state === "active")
  if (!request.item) return page(items, request)
  const item = select(items, request.item)
  if (!item) return
  const detail = await client.items.get(vault.id, item.id)
  if (!("field" in request)) return page(detail.fields, request)
  const field = select(detail.fields, request.field)
  if (field?.value) return { value: field.value, field, detail, vault: vault.id, item: item.id }
}

export class OnePasswordSecrets {
  private client?: { id: string; reader: Promise<Reader> }
  private readonly fields = new Map<string, { secret: Promise<FieldSecret | undefined>; expires: number }>()

  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly box: SecretBox,
    private readonly open = connect) {}

  private async connection() {
    const sealed = await this.store.getGatewayGrant(connectionKey)
    return this.box.open<Connection>(connectionKey, sealed)
  }

  async status() {
    return { vaults: (await this.connection())?.vaults ?? [] }
  }

  async change(token: string | null) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    if (token === null) {
      await this.store.updateGatewayGrant(connectionKey, async () => null)
      this.client = undefined
      return { vaults: [] }
    }
    const previous = await this.store.getGatewayGrant(connectionKey)
    const reader = await this.open(token)
    const vaults = (await reader.vaults.list({ decryptDetails: true })).map(vault => vault.title).sort()
    if (!vaults.length) return
    const id = randomUUID()
    const sealed = this.box.seal(connectionKey, { id, token, vaults })
    await this.store.updateGatewayGrant(connectionKey, async current => {
      if (current !== previous) throw new Error("The 1Password connection changed during verification.")
      return sealed
    })
    this.client = { id, reader: Promise.resolve(reader) }
    return { vaults }
  }

  async forTurn(session: Session, run: Run) {
    const userId = humanRunPrincipal(run)
    if (!usesDirectory(this.config) || !userId || !session.sandboxId) return
    const connection = await this.connection()
    if (!connection) return
    const grant: Grant = {
      connectionId: connection.id, runId: run.id, userId, sessionId: session.id,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, expires: Date.now() + RUN_CREDENTIAL_TTL_MS,
    }
    return this.box.seal(grantPurpose, grant)
  }

  private async authorized(grant: Grant) {
    const live = await activeCredentialGrant(this.store, grant)
    if (!live || !grant.userId || humanRunPrincipal(live.run) !== grant.userId ||
        !await isActiveDirectoryUser(this.store, grant.userId)) return
    const connection = await this.connection()
    return connection?.id === grant.connectionId ? connection : undefined
  }

  private reader(connection: Connection) {
    if (this.client?.id !== connection.id) {
      const reader = this.open(connection.token)
      this.client = { id: connection.id, reader }
      reader.catch(() => {
        if (this.client?.reader === reader) this.client = undefined
      })
    }
    return this.client.reader
  }

  /** Reads a field and its current hosts for the secret proxy. Every request through the proxy can ask, so the result is cached briefly. */
  async readField({ connectionId, vault, item, field }: FieldReference) {
    const connection = await this.connection()
    if (connection?.id !== connectionId) return
    const key = JSON.stringify([connectionId, vault, item, field])
    const now = Date.now()
    for (const [cached, { expires }] of this.fields) if (expires <= now) this.fields.delete(cached)
    const cached = this.fields.get(key)
    if (cached) return cached.secret
    const secret = (async () => {
      const detail = await (await this.reader(connection)).items.get(vault, item)
      const value = detail.fields.find(entry => entry.id === field)?.value
      const hosts = allowedHosts(detail)
      return value && hosts ? { value, hosts } : undefined
    })()
    this.fields.set(key, { secret, expires: now + FIELD_CACHE_MS })
    secret.catch(() => this.fields.delete(key))
    return secret
  }

  async request(token: string, request: Lookup, proxy?: { secrets: SecretProxy; token?: string }) {
    const grant = this.box.open<Grant>(grantPurpose, token)
    if (!grant || !usesDirectory(this.config)) return
    const connection = await this.authorized(grant)
    if (!connection) return
    const result = await lookup(await this.reader(connection), request)
    // The run can end or the admin can replace the connection during an SDK request.
    if (!await this.authorized(grant)) return
    if (!result) return { missing: true }
    if (!("field" in result)) return result
    const { value, field, detail, vault, item } = result
    if (!proxy?.secrets.enabled) return { value }
    const policy = fieldPolicy(detail, { title: field.title, value, fieldType: field.fieldType })
    if (!policy.placeholder) return { value }
    // Without a turn token this sandbox cannot use a placeholder, and it must not get the value instead.
    return await proxy.secrets.addField(proxy.token, grant.runId, {
      connectionId: connection.id, vault, item, field: field.id,
    }, policy.hosts)
  }
}
