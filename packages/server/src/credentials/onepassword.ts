import { randomUUID } from "node:crypto"
import type { Item, ItemOverview, VaultOverview } from "@1password/sdk"
import type { OnePasswordList, OnePasswordMiss, OnePasswordRequest, Run, Session } from "@moyai/shared"
import type { z } from "zod"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"
import { activeCredentialGrant, turnGrantExpiry, runPrincipal, type CredentialGrant } from "./grants.js"

const connectionKey = "organization:onepassword"
const grantPurpose = "onepassword-turn"
type Connection = { id: string; token: string; vaults: string[] }
type Grant = CredentialGrant & { connectionId: string }
type Named = { id: string; title: string }
type Reader = {
  vaults: { list(options: { decryptDetails: true }): Promise<Pick<VaultOverview, "id" | "title">[]> }
  items: {
    list(vaultId: string): Promise<Pick<ItemOverview, "id" | "title" | "state">[]>
    get(vaultId: string, itemId: string): Promise<Pick<Item, "fields">>
  }
}

async function connect(auth: string): Promise<Reader> {
  const { createClient } = await import("@1password/sdk")
  return createClient({ auth, integrationName: "Moyai", integrationVersion: "v2.0.0" })
}

function select<T extends Named>(missing: OnePasswordMiss["missing"], entries: T[], name: string): T | OnePasswordMiss {
  const byId = entries.find(entry => entry.id === name)
  if (byId) return byId
  const matches = entries.filter(entry => entry.title === name)
  if (!matches.length) return { missing, reason: "not_found" }
  if (matches.length > 1) return { missing, reason: "ambiguous", ids: matches.map(entry => entry.id) }
  return matches[0]
}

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

async function lookup(client: Reader, request: Lookup) {
  const vaults = await client.vaults.list({ decryptDetails: true })
  if (!request.vault) return page(vaults, request)
  const vault = select("vault", vaults, request.vault)
  if ("missing" in vault) return vault
  const items = (await client.items.list(vault.id)).filter(item => item.state === "active")
  if (!request.item) return page(items, request)
  const item = select("item", items, request.item)
  if ("missing" in item) return item
  const { fields } = await client.items.get(vault.id, item.id)
  if (!("field" in request)) return page(fields, request)
  const field = select("field", fields, request.field)
  if ("missing" in field) return field
  if (field.value) return { value: field.value }
  return { missing: "field", reason: "empty" } satisfies OnePasswordMiss
}

export class OnePasswordSecrets {
  private client?: { id: string; reader: Promise<Reader> }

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
    const userId = await runPrincipal(this.store, run)
    if (!usesDirectory(this.config) || !userId || !session.sandboxId) return
    const connection = await this.connection()
    if (!connection) return
    const grant: Grant = {
      connectionId: connection.id, runId: run.id, userId, sessionId: session.id,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, ...turnGrantExpiry(),
    }
    return this.box.seal(grantPurpose, grant)
  }

  private async authorized(grant: Grant) {
    const live = await activeCredentialGrant(this.store, grant)
    if (!live || !grant.userId || await runPrincipal(this.store, live.run) !== grant.userId ||
        !await isActiveDirectoryUser(this.store, grant.userId)) return
    const connection = await this.connection()
    return connection?.id === grant.connectionId ? connection : undefined
  }

  async request(token: string, request: Lookup) {
    const grant = this.box.open<Grant>(grantPurpose, token)
    if (!grant || !usesDirectory(this.config)) return
    const connection = await this.authorized(grant)
    if (!connection) return
    if (this.client?.id !== connection.id) {
      const reader = this.open(connection.token)
      this.client = { id: connection.id, reader }
      reader.catch(() => {
        if (this.client?.reader === reader) this.client = undefined
      })
    }
    const result = await lookup(await this.client.reader, request)
    // The run can end or the admin can replace the connection during an SDK request.
    if (await this.authorized(grant)) return result
  }
}
