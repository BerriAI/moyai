import { createHash, createHmac, randomUUID } from "node:crypto"
import { z } from "zod"
import type { Bot, GatewayAgent } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { A2AGatewayOptions } from "./a2a-gateway.js"
import type { GatewaySettings } from "./settings.js"
import { isDirectProvider, stripTrailingSlashes } from "@moyai/core"
import { botStore } from "../plugins/bots/store.js"

export const A2A_PROTOCOL_VERSION = "0.3.0"

export function botAgentCard(bot: Bot, baseUrl: string) {
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: bot.name,
    description: bot.description || `${bot.name} is a Moyai coding agent.`,
    url: `${baseUrl}/a2a/bots/${bot.id}`,
    preferredTransport: "JSONRPC",
    version: "1.0.0",
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{
      id: "coding-task",
      name: `${bot.name} task`,
      description: bot.description || "Run a background coding task and report the result.",
      tags: ["coding"],
    }],
  }
}

export function botCallbackKey(secret: string, botId: string) {
  return createHmac("sha256", secret).update(`moyai-a2a-callback-v1:${botId}`).digest("base64url")
}

const registration = z.object({ id: z.string().uuid(), digest: z.string() })
const pending = z.object({ marker: z.string().uuid(), name: z.string(), url: z.string() })
const remote = z.object({
  agent_id: z.string(), agent_name: z.string(),
  agent_card_params: z.object({ url: z.string().nullish(), skills: z.array(z.object({
    tags: z.array(z.string()).nullish(),
  })).nullish() }).nullish(),
})
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const registrationPrefix = (url: string) => `a2a-registration:${hash(url)}:`

export async function registeredBots(store: Store, settings?: GatewaySettings) {
  const connection = await settings?.botConnection()
  if (!connection) return new Map<string, string>()
  const prefix = registrationPrefix(connection.url)
  const rows = await store.listGatewayGrants(prefix)
  const ids = new Map<string, string>()
  for (const row of rows) {
    const entry = registration.parse(JSON.parse(row.encrypted))
    ids.set(entry.id, row.key.slice(prefix.length))
  }
  return ids
}

/** Provisioning uses the deployment's management connection. It grants no user access. */
export async function syncBotAgents(config: AppConfig, store: Store, settings: GatewaySettings, options: A2AGatewayOptions) {
  if (config.a2aRegistration === "manual") return
  const connection = await settings.agentRegistrationConnection()
  if (!connection?.token || isDirectProvider(connection.url)) return
  const prefix = registrationPrefix(connection.url)
  // Older replicas parse every a2a-registration row as a completed registration.
  const intents = `a2a-pending:${hash(connection.url)}:`
  const previous = await store.listGatewayGrants(prefix)
  const unfinished = await store.listGatewayGrants(intents)
  const policy = await options.current()
  if (!policy && !previous.length && !unfinished.length) return
  const ids = new Set(previous.map(row => row.key.slice(prefix.length)))
  for (const row of unfinished) ids.add(row.key.slice(intents.length))
  if (policy) for (const bot of await botStore(store).listBots()) if (bot.enabled && !bot.incognito) ids.add(bot.id)
  const base = stripTrailingSlashes(config.a2aAdvertisedBaseUrl ?? config.publicUrl)
  const send = (method: string, path: string, body?: object) => settings.request(connection, path, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  // One lock per bot. A name collision must never cause us to adopt or delete another agent.
  let failed = false
  for (const id of ids) {
    try {
      const key = prefix + id
      const intentKey = intents + id
      // Commit the creation identity before the network write. On a lost reply or
      // rollback, only recover an exact match for our nonce, name and callback.
      await store.updateGatewayGrant(key, async (saved, tx) => {
        if (saved) return saved
        const bot = await botStore(tx).getBot(id)
        const current = await options.current(tx)
        if (!current || !bot?.enabled || bot.incognito || !config.a2aSecret) return null
        await tx.updateGatewayGrant(intentKey, async existing => existing ?? JSON.stringify({
          marker: randomUUID(), name: current.agentTemplate.replaceAll("{botId}", id), url: botAgentCard(bot, base).url,
        }))
        return null
      })
      await store.updateGatewayGrant(key, async (saved, tx) => {
        const intent = (await tx.listGatewayGrants(intentKey)).find(row => row.key === intentKey)
        if (!saved && !intent) return null
        const entry = intent && pending.parse(JSON.parse(intent.encrypted))
        let prior = saved ? registration.parse(JSON.parse(saved)) : undefined
        if (entry && !prior) {
          const response = await send("GET", "/v1/agents")
          if (!response.ok) throw new Error("Agent recovery failed")
          const matches = z.array(remote).parse(await response.json()).filter(row => row.agent_name === entry.name)
          if (matches.length) {
            const card = matches[0].agent_card_params
            if (matches.length !== 1 || card?.url !== entry.url ||
              !card.skills?.some(skill => skill.tags?.includes(`moyai-registration:${entry.marker}`))) {
              throw new Error("Agent registration conflict")
            }
            prior = registration.parse({ id: matches[0].agent_id, digest: "" })
          }
        }
        const clearIntent = async () => {
          if (intent) await tx.updateGatewayGrant(intentKey, async () => null)
        }
        const bot = await botStore(tx).getBot(id)
        const current = await options.current(tx)
        if (!current || !bot?.enabled || bot.incognito || !config.a2aSecret) {
          if (prior) {
            const removed = await send("DELETE", `/v1/agents/${prior.id}`)
            if (!removed.ok && removed.status !== 404) throw new Error("Agent removal failed")
          }
          await clearIntent()
          return null
        }
        const payload = {
          agent_name: current.agentTemplate.replaceAll("{botId}", id),
          agent_card_params: botAgentCard(bot, base),
          litellm_params: { api_key: botCallbackKey(config.a2aSecret, id) },
        }
        const digest = hash(JSON.stringify(payload))
        // Commit recovered ownership before a PATCH could remove its marker.
        if (prior && entry) {
          await clearIntent()
          return JSON.stringify(prior)
        }
        if (prior && prior.digest === digest) return saved
        if (prior) {
          const updated = await send("PATCH", `/v1/agents/${prior.id}`, payload)
          if (updated.ok) return JSON.stringify({ id: prior.id, digest })
          if (updated.status !== 404) throw new Error("Agent update failed")
          return null // The next sync will persist a new intent before creating.
        }
        if (!entry) throw new Error("Missing registration intent")
        if (entry.name !== payload.agent_name || entry.url !== payload.agent_card_params.url) {
          await clearIntent()
          return null
        }
        payload.agent_card_params.skills[0].tags.push(`moyai-registration:${entry.marker}`)
        const created = await send("POST", "/v1/agents", payload)
        if (!created.ok) throw new Error("Agent registration failed")
        const result = z.object({ agent_id: z.string().uuid() }).parse(await created.json())
        await clearIntent()
        return JSON.stringify({ id: result.agent_id, digest })
      })
    } catch { failed = true }
  }
  if (failed) throw new Error("Some bot registrations failed")
}

type Request = (path: string, init: RequestInit) => Promise<Response>
const agent = z.object({
  agent_id: z.string().regex(/^[\w-][\w.-]{0,255}$/), agent_name: z.string().min(1),
  agent_card_params: z.object({
    name: z.string().nullish(), description: z.string().nullish(),
    skills: z.array(z.object({ name: z.string() })).nullish(),
  }).nullish(),
})

/** LiteLLM filters this list using the caller's grants. Never return credentials, headers or upstream URLs. */
type LocalAgent = (id: string, name: string) => string | undefined
export async function listGatewayAgents(request: Request, local?: LocalAgent): Promise<GatewayAgent[]> {
  const response = await request("/v1/agents", { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error("Gateway agent listing failed")
  return z.array(z.unknown()).parse(await response.json()).flatMap(row => {
    const parsed = agent.safeParse(row)
    if (!parsed.success) return []
    const { agent_id, agent_name, agent_card_params: card } = parsed.data
    // Legacy memory records have no callable card.
    if (!card && / \(Moyai bot-[^)]+\)$/.test(agent_name)) return []
    const botId = local?.(agent_id, agent_name)
    return [{ id: agent_id, ...(botId && { botId }), name: card?.name || agent_name, description: card?.description ?? "",
      skills: card?.skills?.map(skill => skill.name) ?? [] }]
  })
}

const parts = z.array(z.object({ text: z.string().optional() }).passthrough()).optional()
const result = z.object({
  id: z.string().optional(), parts, status: z.object({ state: z.string(), message: z.object({ parts }).optional() }).optional(),
  artifacts: z.array(z.object({ parts })).optional(),
})

export class AgentNotAccessible extends Error {}
export class AgentDiscoveryFailed extends Error {}

/** External agents get only the explicit prompt, never a Moyai identity assertion or tool grant. */
export async function sendAgentMessage(request: Request, id: string, prompt: string, messageId: string = randomUUID(), local?: LocalAgent) {
  const agents = await listGatewayAgents(request, local).catch(() => { throw new AgentDiscoveryFailed() })
  if (!agents.some(item => item.id === id && !item.botId)) throw new AgentNotAccessible("Agent is not accessible")
  const response = await request(`/a2a/${encodeURIComponent(id)}`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ jsonrpc: "2.0", id: messageId, method: "message/send", params: {
      message: { kind: "message", role: "user", messageId, parts: [{ kind: "text", text: prompt }] },
    } }),
  })
  if (!response.ok) throw new Error("Gateway agent request failed")
  const envelope = z.object({ result: z.union([z.object({ task: result }), z.object({ message: result }), result]) }).parse(await response.json())
  const value = envelope.result
  const reply = "task" in value ? value.task : "message" in value ? value.message : value
  const text = [...reply.parts ?? [], ...reply.status?.message?.parts ?? [], ...reply.artifacts?.flatMap(a => a.parts ?? []) ?? []]
    .map(part => part.text).filter(Boolean).join("\n").slice(0, 32000)
  if (!text && !reply.id) throw new Error("Unexpected agent response")
  return { taskId: reply.id, status: reply.status?.state, text }
}
