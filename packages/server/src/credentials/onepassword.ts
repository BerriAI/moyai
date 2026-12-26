import type { Item, ItemOverview } from "@1password/sdk"
import { reveal, seal } from "@moyai/shared"
import { z } from "zod"
import { select, type SecretEntry, type SecretReader, type SecretSource } from "./secret-sources.js"

type Client = {
  vaults: { list(options: { decryptDetails: true }): Promise<SecretEntry[]> }
  items: {
    list(vaultId: string): Promise<Pick<ItemOverview, "id" | "title" | "state">[]>
    get(vaultId: string, itemId: string): Promise<Pick<Item, "fields">>
  }
}

/** An admin adds this field to an item to keep all of its values from the agent. */
const HOST_FIELD = "moyai_host"

/** An item with two of these fields has no valid host. */
function itemHost(fields: Item["fields"]) {
  const hosts = fields.filter(field => field.title.trim().toLowerCase() === HOST_FIELD)
  if (hosts.length) return hosts.length === 1 ? hosts[0]!.value : ""
}

async function open(auth: string): Promise<Client> {
  const { createClient } = await import("@1password/sdk")
  return createClient({ auth, integrationName: "Moyai", integrationVersion: "v2.0.0" })
}

function reader(client: Client): SecretReader {
  const vaults = () => client.vaults.list({ decryptDetails: true })
  const activeItems = async (vaultId: string) => (await client.items.list(vaultId)).filter(item => item.state === "active")

  async function fields(vaultName: string, itemName: string) {
    const vault = select(await vaults(), vaultName)
    const item = vault && select(await activeItems(vault.id), itemName)
    return item && (await client.items.get(vault.id, item.id)).fields
  }

  return {
    async list([vaultName, itemName, ...deeper]) {
      if (vaultName === undefined) return vaults()
      if (itemName !== undefined) return deeper.length ? undefined : fields(vaultName, itemName)
      const vault = select(await vaults(), vaultName)
      return vault && activeItems(vault.id)
    },
    async read(path) {
      if (path.length !== 3) return
      const [vaultName, itemName, fieldName] = path
      const found = await fields(vaultName, itemName) ?? []
      const value = seal(select(found, fieldName)?.value)
      return value && { value, host: itemHost(found) }
    },
  }
}

export function onePasswordSource(connect = open): SecretSource {
  return {
    id: "onepassword",
    label: "1Password",
    levels: ["vault", "item", "field"],
    credential: z.string().trim().startsWith("ops_").max(12_000),
    messages: {
      credential: "Enter a 1Password service account token.",
      empty: "Give the service account read access to at least one vault.",
      failed: "Could not update 1Password. Check the service account token and vault access.",
    },
    connect: async credential => reader(await connect(reveal(credential))),
  }
}
