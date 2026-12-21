import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import type { Store } from "../db/store.js"
import type { DelegatedGatewayLogin } from "./login.js"
import type { GatewaySettings } from "./settings.js"
import { isDirectProvider } from "./identity.js"
import { AccountError } from "../auth/accounts.js"

type Connection = NonNullable<Awaited<ReturnType<GatewaySettings["current"]>>>
type Registry = {
  agents: Record<string, { id: string; name: string }>
  grants: string[]
  reader?: { user_id: string; key: string }
}
const agent = z.object({ agent_name: z.string(), agent_id: z.string().uuid() })
const unavailable = () => new AccountError("Bot knowledge isn’t ready. Check that the gateway service account can manage agents and their grants.", 503)

function registryKey(connection: Connection) {
  return "bot-memory:" + createHash("sha256").update(connection.url).digest("hex")
}

// LiteLLM grants do not track Moyai visibility. Give a server-only, memory-only
// identity access to the registered agents and enforce live bot access in Moyai.
// Never change a person's gateway permissions when a bot is shared or unshared.
export class BotKnowledge {
  constructor(private store: Store, private settings: GatewaySettings, private login: Pick<DelegatedGatewayLogin, "seal" | "open">) {}

  private async connection() {
    const connection = await this.settings.current()
    if (connection?.token && !isDirectProvider(connection.url)) return connection
  }

  async forBot(botId: string) {
    const connection = await this.connection()
    if (!connection) throw unavailable()
    const key = registryKey(connection)
    const registry = this.login.open<Registry>(key, await this.store.getGatewayGrant(key))
    const id = registry?.agents[botId]?.id
    const token = registry?.reader?.key
    if (!id || !token) throw unavailable()
    return { id, request: (path: string, init: RequestInit) => this.settings.request({ ...connection, token }, path, init) }
  }

  async sync() {
    const connection = await this.connection()
    if (!connection) return
    const send = async (path: string, method = "GET", body?: object) => {
      const response = await this.settings.request(connection, path, {
        method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      })
      const data = await response.json().catch(() => null)
      if (response.status === 404 && method === "DELETE") return
      if (!response.ok) throw unavailable()
      return data
    }
    const key = registryKey(connection)
    const bots = await this.store.listBots()
    if (!bots.length && !await this.store.getGatewayGrant(key)) return
    const status = await send("/memory/settings")
    if (!z.object({ enabled: z.literal(true) }).safeParse(status).success) return
    // Serialize provisioning across replicas. Keep the same agent through renames.
    await this.store.updateGatewayGrant(key, async (previous, tx) => {
      const registry = this.login.open<Registry>(key, previous)
      if (previous && !registry) throw unavailable()
      const agents = { ...registry?.agents }
      const current = await tx.listBots()
      const active = current.filter(bot => bot.enabled)
      const changed = current.filter(bot => agents[bot.id]?.name !== bot.name && (bot.enabled || agents[bot.id]))
      const removed = Object.keys(agents).filter(id => !current.some(bot => bot.id === id))
      const grants = active.map(bot => agents[bot.id]?.id)
      if (!changed.length && !removed.length && registry?.reader &&
        JSON.stringify(grants.sort()) === JSON.stringify(registry.grants)) return previous
      // Recover a registration if the worker exited between the POST and commit.
      const existing = changed.some(bot => !agents[bot.id])
        ? z.array(agent).parse(await send("/v1/agents")) : []
      for (const bot of changed) {
        const name = bot.name + " (Moyai " + bot.id + ")"
        const prior = agents[bot.id]
        const result = prior
          ? await send("/v1/agents/" + prior.id, "PATCH", { agent_name: name })
          : existing.find(row => row.agent_name === name) ?? await send("/v1/agents", "POST", { agent_name: name })
        agents[bot.id] = { id: agent.parse(result).agent_id, name: bot.name }
      }
      for (const id of removed) {
        await send("/v1/agents/" + agents[id].id, "DELETE")
        delete agents[id]
      }
      const ids = active.map(bot => agents[bot.id].id).sort()
      let reader = registry?.reader
      const object_permission = { agents: ids }
      if (!reader && ids.length) {
        // /user/new does not apply allowed_routes to its auto-created key.
        const user_id = "moyai-memory-" + randomUUID()
        await send("/user/new", "POST", { user_id, user_role: "internal_user", auto_create_key: false, object_permission })
        const issued = await send("/key/generate", "POST", { user_id, allowed_routes: ["/v1/memory", "/v1/memory/*"] })
        reader = { user_id, key: z.object({ key: z.string().min(1) }).parse(issued).key }
      } else if (reader && JSON.stringify(ids) !== JSON.stringify(registry?.grants)) {
        await send("/user/update", "POST", { user_id: reader.user_id, object_permission })
      }
      return this.login.seal(key, { agents, grants: ids, reader })
    })
  }
}
