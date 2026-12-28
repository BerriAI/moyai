import { createHash, createHmac, randomUUID } from "node:crypto"
import { z } from "zod"
import type { Bot, GatewayAgent } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { A2AGatewayOptions } from "./a2a-gateway.js"
import type { GatewaySettings } from "./settings.js"
import { isDirectProvider } from "./identity.js"
import { stripTrailingSlashes } from "./url.js"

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
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const registrationPrefix = (url: string) => `a2a-registration:${hash(url)}:`

export async function registeredBots(store: Store, settings?: GatewaySettings) {
  const connection = await settings?.botConnection()
  if (!connection) return new Map<string, string>()
  const prefix = registrationPrefix(connection.url)
  const rows = await store.listGatewayGrants(prefix)
  return new Map(rows.map(row => [registration.parse(JSON.parse(row.encrypted)).id, row.key.slice(prefix.length)]))
}

/** Provisioning uses the deployment's management connection. It grants no user access. */
export async function syncBotAgents(config: AppConfig, store: Store, settings: GatewaySettings, options: A2AGatewayOptions) {
  const connection = await settings.agentRegistrationConnection()
  if (!connection?.token || isDirectProvider(connection.url)) return
  const prefix = registrationPrefix(connection.url)
  const previous = await store.listGatewayGrants(prefix)
  const policy = await options.current()
  if (!policy && !previous.length) return
  const ids = new Set(previous.map(row => row.key.slice(prefix.length)))
  if (policy) for (const bot of await store.listBots()) if (bot.enabled && !bot.incognito) ids.add(bot.id)
  const base = stripTrailingSlashes(config.a2aAdvertisedBaseUrl ?? config.publicUrl)
  const send = (method: string, path: string, body?: object) => settings.request(connection, path, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  // One lock per bot. A name collision must never cause us to adopt or delete another agent.
  let failed = false
  for (const id of ids) {
    try {
      await store.updateGatewayGrant(prefix + id, async (saved, tx) => {
        const prior = saved ? registration.parse(JSON.parse(saved)) : undefined
        const bot = await tx.getBot(id)
        const current = await options.current(tx)
        if (!current || !bot?.enabled || bot.incognito || !config.a2aSecret) {
          if (prior) {
            const removed = await send("DELETE", `/v1/agents/${prior.id}`)
            if (!removed.ok && removed.status !== 404) throw new Error("Agent removal failed")
          }
          return null
        }
        const payload = {
          agent_name: current.agentTemplate.replaceAll("{botId}", id),
          agent_card_params: botAgentCard(bot, base),
          litellm_params: { api_key: botCallbackKey(config.a2aSecret, id) },
        }
        const digest = hash(JSON.stringify(payload))
        if (prior && prior.digest === digest) return saved
        if (prior) {
          const updated = await send("PATCH", `/v1/agents/${prior.id}`, payload)
          if (updated.ok) return JSON.stringify({ id: prior.id, digest })
          if (updated.status !== 404) throw new Error("Agent update failed")
        }
        const created = await send("POST", "/v1/agents", payload)
        if (!created.ok) throw new Error("Agent registration failed")
        const result = z.object({ agent_id: z.string().uuid() }).parse(await created.json())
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
export async function listGatewayAgents(request: Request): Promise<GatewayAgent[]> {
  const response = await request("/v1/agents", { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error("Gateway agent listing failed")
  return z.array(z.unknown()).parse(await response.json()).flatMap(row => {
    const parsed = agent.safeParse(row)
    if (!parsed.success) return []
    const { agent_id, agent_name, agent_card_params: card } = parsed.data
    // Legacy memory records have no callable card.
    if (!card && / \(Moyai bot-[^)]+\)$/.test(agent_name)) return []
    return [{ id: agent_id, name: card?.name || agent_name, description: card?.description ?? "",
      skills: card?.skills?.map(skill => skill.name) ?? [] }]
  })
}

const parts = z.array(z.object({ text: z.string().optional() }).passthrough()).optional()
const result = z.object({
  id: z.string().optional(), parts, status: z.object({ state: z.string(), message: z.object({ parts }).optional() }).optional(),
  artifacts: z.array(z.object({ parts })).optional(),
})

/** External agents get only the explicit prompt, never a Moyai identity assertion or tool grant. */
export async function sendAgentMessage(request: Request, id: string, prompt: string, messageId: string = randomUUID()) {
  const agents = await listGatewayAgents(request)
  if (!agents.some(item => item.id === id)) throw new Error("Agent is not accessible")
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
