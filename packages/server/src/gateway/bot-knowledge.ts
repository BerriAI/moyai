import { createHash, randomBytes, randomUUID } from "node:crypto"
import { z } from "zod"
import type { Store } from "../db/store.js"
import type { DelegatedGatewayLogin } from "./login.js"
import type { GatewaySettings } from "./settings.js"
import { isDirectProvider } from "@moyai/core"
import { AccountError } from "../auth/accounts.js"
import { botStore } from "../plugins/bots/store.js"

type Connection = NonNullable<Awaited<ReturnType<GatewaySettings["current"]>>>
type Registry = {
  agents: Record<string, { id: string; name: string }>
  grants: string[]
  issued?: boolean
  reader: { user_id: string; key: string }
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

  // Registering agents is administration. A sign-in or personal-key connection stores no service
  // token, so provisioning uses the deployment credential, only at the gateway it was issued for.
  private async connection() {
    const connection = await this.settings.agentRegistrationConnection()
    if (connection?.token && !isDirectProvider(connection.url)) return connection
  }

  async forBot(botId: string) {
    const connection = await this.connection()
    if (!connection) throw unavailable()
    const key = registryKey(connection)
    const read = async () => this.login.open<Registry>(key, await this.store.getGatewayGrant(key))
    let registry = await read()
    if (!registry?.reader || !registry.grants.includes(registry.agents[botId]?.id)) {
      // A first chat can start before background provisioning has committed.
      await this.sync()
      registry = await read()
    }
    const id = registry?.agents[botId]?.id
    const token = registry?.reader?.key
    if (!id || !token || !registry?.grants.includes(id)) throw unavailable()
    return { id, request: (path: string, init: RequestInit) => this.settings.request({ ...connection, token }, path, init) }
  }

  async setup() {
    const connection = await this.connection()
    if (!connection) return
    const response = await this.settings.request(connection, "/memory/settings", { signal: AbortSignal.timeout(3000) })
    const data = await response.json().catch(() => null)
    if (response.status === 404) return "upgrade" as const
    if (response.ok && z.object({ enabled: z.literal(false) }).safeParse(data).success) return "enable" as const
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
    const bots = await botStore(this.store).listBots()
    if (!bots.some(bot => bot.enabled) && !await this.store.getGatewayGrant(key)) return
    const status = await send("/memory/settings")
    if (!z.object({ enabled: z.literal(true) }).safeParse(status).success) return
    // Persist the intended identity before any remote writes. A retry after a
    // crash can then upsert the same user and recover the same restricted key.
    await this.store.updateGatewayGrant(key, async previous => {
      const saved = this.login.open<Registry>(key, previous)
      if (previous && !saved) throw unavailable()
      if (saved?.reader) return previous
      return this.login.seal(key, {
        agents: saved?.agents ?? {}, grants: [],
        reader: { user_id: "moyai-memory-" + randomUUID(), key: "sk-" + randomBytes(32).toString("hex") },
      } satisfies Registry)
    })
    // Serialize provisioning across replicas. Keep the same agent through renames.
    await this.store.updateGatewayGrant(key, async (previous, tx) => {
      const registry = this.login.open<Registry>(key, previous)
      if (!registry) throw unavailable()
      const { agents, reader } = registry
      const current = await botStore(tx).listBots()
      const active = current.filter(bot => bot.enabled)
      const changed = current.filter(bot => agents[bot.id]?.name !== bot.name && (bot.enabled || agents[bot.id]))
      const removed = Object.keys(agents).filter(id => !current.some(bot => bot.id === id))
      const grants = active.map(bot => agents[bot.id]?.id)
      if (!changed.length && !removed.length &&
        JSON.stringify(grants.sort()) === JSON.stringify(registry.grants)) return previous
      // Recover a registration if the worker exited between the POST and commit.
      const existing = changed.some(bot => !agents[bot.id])
        ? z.array(z.object({ agent_name: z.string(), agent_id: z.string() })).parse(await send("/v1/agents")) : []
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
      if (JSON.stringify(ids) !== JSON.stringify(registry.grants)) {
        await send("/user/update", "POST", {
          user_id: reader.user_id, user_role: "internal_user", object_permission: { agents: ids },
        })
      }
      if (ids.length && !registry.issued) {
        try {
          const issued = await send("/key/generate", "POST", { ...reader, allowed_routes: ["/v1/memory", "/v1/memory/*"] })
          if (z.object({ key: z.string() }).parse(issued).key !== reader.key) throw unavailable()
        } catch {
          // A previous request may have committed before its response was lost.
          const probe = await this.settings.request({ ...connection, token: reader.key }, "/v1/memory?query=&page_size=1",
            { signal: AbortSignal.timeout(3000) })
          const result = z.object({ spaces: z.array(z.object({ scope: z.string(), scope_id: z.string() })) })
            .safeParse(await probe.json().catch(() => null))
          if (!probe.ok || !result.data?.spaces.some(s => s.scope === "personal" && s.scope_id === reader.user_id)) throw unavailable()
        }
        registry.issued = true
      }
      return this.login.seal(key, { ...registry, grants: ids })
    })
  }
}
