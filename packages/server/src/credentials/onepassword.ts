import { randomUUID } from "node:crypto"
import type { Item, ItemOverview, VaultOverview } from "@1password/sdk"
import type { OnePasswordList, OnePasswordRequest, Run, Session } from "@moyai/shared"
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

function select<T extends Named>(entries: T[], name: string) {
  const byId = entries.find(entry => entry.id === name)
  if (byId) return byId
  const matches = entries.filter(entry => entry.title === name)
  if (matches.length !== 1) return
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

// A miss names the level that did not resolve and the titles the agent can pick
// from. These are the same titles a listing returns, never a field value. Close
// titles come first, but they never hide the rest: `more` says when some are cut.
function miss(missing: "vault" | "item" | "field", entries: Named[], name?: string) {
  const wanted = name?.toLowerCase()
  const isClose = (entry: Named) => {
    const title = entry.title.toLowerCase()
    return !!wanted && !!title && (title.includes(wanted) || wanted.includes(title))
  }
  const choices = [...entries.filter(isClose), ...entries.filter(entry => !isClose(entry))]
  return {
    missing,
    entries: choices.slice(0, 20).map(({ id, title }) => ({ id, title })),
    more: choices.length > 20 ? true : undefined,
  }
}

async function lookup(client: Reader, request: Lookup) {
  const vaults = await client.vaults.list({ decryptDetails: true })
  if (!request.vault) return request.item ? miss("vault", vaults) : page(vaults, request)
  const vault = select(vaults, request.vault)
  if (!vault) return miss("vault", vaults, request.vault)
  const items = (await client.items.list(vault.id)).filter(item => item.state === "active")
  if (!request.item) return page(items, request)
  const item = select(items, request.item)
  if (!item) return miss("item", items, request.item)
  const { fields } = await client.items.get(vault.id, item.id)
  if (!("field" in request)) return page(fields, request)
  const field = select(fields, request.field)
  if (field?.value) return { value: field.value }
  return miss("field", fields.filter(entry => entry.value), request.field)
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
