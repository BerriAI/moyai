import { createHmac, timingSafeEqual } from "node:crypto"
import { z } from "zod"
import type { A2AGatewayOptionsInput, A2AGatewayOptionsView } from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import { registeredBots } from "./agents.js"
import type { GatewaySettings } from "./settings.js"
import type { Store } from "../db/store.js"
import { botStore } from "../plugins/bots/store.js"

export const A2A_GATEWAY_OPTIONS_KEY = "a2a_gateway_options"
export const DEFAULT_AGENT_TEMPLATE = "moyai-{botId}"
const ASSERTION_TTL_SECONDS = 300
const REQUEST_TIMEOUT_MS = 30_000

export class A2AGatewayError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 400) {
    super(message)
    this.statusCode = statusCode
  }
}

/**
 * Delegation assertions stand in for the owner's identity, so they are only
 * signed and accepted when the deployment set its own session secret. The
 * public development default would let anyone holding the A2A bearer mint one.
 */
export function delegationSecretUsable(sessionSecret: string): boolean {
  return sessionSecret !== DEFAULT_SESSION_SECRET && sessionSecret.length >= 32
}

const WEAK_SECRET_MESSAGE = "Set MOYAI_SESSION_SECRET to a random string of at least 32 characters before routing bot-to-bot delegation through an A2A gateway."

const AgentTemplateSchema = z.string().trim().min(1).max(256)
  .refine(value => value.includes("{botId}"), "The agent template must contain a {botId} placeholder.")
  .refine(value => /^[\w.{}-]+$/.test(value), "The agent template may only use letters, digits, '.', '_', '-' and the {botId} placeholder.")

export const A2AGatewayOptionsInputSchema = z.object({
  enabled: z.boolean().optional(),
  agentTemplate: AgentTemplateSchema.nullable().optional(),
}).strict()

// A legacy URL means routing was enabled. Never use it as a credential destination.
function storedOptions(value: Record<string, unknown> = {}) {
  const enabled = z.boolean().parse(value.enabled ?? Boolean(value.url))
  const agentTemplate = AgentTemplateSchema.parse(value.agentTemplate ?? DEFAULT_AGENT_TEMPLATE)
  return { enabled, agentTemplate }
}

// Manual gateway routes can outlive a template change or settings reset.
const previousTemplatesKey = "a2a_previous_templates"
async function previousTemplates(store: Store) {
  return z.array(AgentTemplateSchema).parse((await store.getSetting(previousTemplatesKey))?.value.templates ?? [])
}

async function rememberTemplate(tx: Store, template: string) {
  const templates = await previousTemplates(tx)
  if (!templates.includes(template)) await tx.putSetting(previousTemplatesKey, { templates: [...templates, template] })
}

export class A2AGatewayOptions {
  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly settings?: GatewaySettings) {}

  registeredBots() {
    return registeredBots(this.store, this.settings)
  }

  async localAgents() {
    const { agentTemplate } = await this.view()
    const [ids, bots] = await Promise.all([this.registeredBots(), botStore(this.store).listBots()])
    // Match the gateway routing name, not the editable display name on its card.
    const templates = new Set([agentTemplate, DEFAULT_AGENT_TEMPLATE, ...await previousTemplates(this.store)])
    const names = new Map<string, string>()
    for (const template of templates) {
      for (const bot of bots) names.set(template.replaceAll("{botId}", bot.id), bot.id)
    }
    return (id: string, name: string) => ids.get(id) ?? names.get(name)
  }

  async target(botId: string) {
    if (this.config.a2aRegistration === "manual") return undefined
    const connection = await this.settings?.agentRegistrationConnection()
    if (!connection?.token || !this.config.a2aSecret) return undefined // manually configured routes
    const registered = await this.registeredBots()
    const id = [...registered].find(([, localId]) => localId === botId)?.[0]
    // Never send a prompt to an unrelated agent that claimed the template name.
    if (!id) throw new A2AGatewayError("This bot is not yet registered on the gateway.", 503)
    return id
  }

  async current(store = this.store) {
    const { enabled, agentTemplate } = storedOptions((await store.getSetting(A2A_GATEWAY_OPTIONS_KEY))?.value)
    if (!enabled) return null
    if (!delegationSecretUsable(this.config.sessionSecret)) throw new A2AGatewayError(WEAK_SECRET_MESSAGE, 503)
    return { agentTemplate }
  }

  async view(): Promise<A2AGatewayOptionsView> {
    const row = await this.store.getSetting(A2A_GATEWAY_OPTIONS_KEY)
    return { ...storedOptions(row?.value), updatedAt: row?.updatedAt ?? null }
  }

  async save(raw: A2AGatewayOptionsInput): Promise<A2AGatewayOptionsView> {
    const parsed = A2AGatewayOptionsInputSchema.safeParse(raw)
    if (!parsed.success) {
      throw new A2AGatewayError(parsed.error.issues[0]?.message ?? "Invalid A2A gateway options.")
    }
    await this.store.withDirectoryLock(async tx => {
      const previous = storedOptions((await tx.getSetting(A2A_GATEWAY_OPTIONS_KEY))?.value)
      const next = storedOptions({ ...previous, ...parsed.data })
      if (next.enabled && !delegationSecretUsable(this.config.sessionSecret)) throw new A2AGatewayError(WEAK_SECRET_MESSAGE)
      if (previous.agentTemplate !== next.agentTemplate) await rememberTemplate(tx, previous.agentTemplate)
      await tx.putSetting(A2A_GATEWAY_OPTIONS_KEY, next)
    })
    return this.view()
  }

  async reset(): Promise<A2AGatewayOptionsView> {
    await this.store.withDirectoryLock(async tx => {
      const previous = storedOptions((await tx.getSetting(A2A_GATEWAY_OPTIONS_KEY))?.value)
      await rememberTemplate(tx, previous.agentTemplate)
      await tx.putSetting(A2A_GATEWAY_OPTIONS_KEY, null)
    })
    return this.view()
  }
}

/**
 * Owner and parent-turn assertion a Moyai deployment attaches to an outbound
 * gateway-routed delegation. Signed with a key derived from the deployment's
 * session secret, which never leaves the deployment, so the gateway (which
 * holds only the A2A secret) can forward but not mint one. The inbound A2A
 * route uses it in place of the owner's request identity and runs the regular
 * delegation admission checks against the asserted parent turn.
 */
export interface DelegationAssertion {
  ownerId: string
  teamId: string | null
  botId: string
  parentSessionId: string
  parentRunId: string
  messageId: string
  /** Unix epoch seconds. */
  exp: number
}

const DelegationAssertionSchema = z.object({
  ownerId: z.string().min(1),
  teamId: z.string().min(1).nullable(),
  botId: z.string().min(1),
  parentSessionId: z.string().min(1),
  parentRunId: z.string().min(1),
  messageId: z.string().min(1),
  exp: z.number().int(),
  sig: z.string().min(1),
})

function assertionHmac(sessionSecret: string, assertion: DelegationAssertion): string {
  const canonical = JSON.stringify([
    assertion.ownerId, assertion.teamId, assertion.botId,
    assertion.parentSessionId, assertion.parentRunId, assertion.messageId, assertion.exp,
  ])
  return createHmac("sha256", `moyai-a2a-delegation-v1:${sessionSecret}`).update(canonical).digest("base64url")
}

export function signDelegation(sessionSecret: string, assertion: Omit<DelegationAssertion, "exp"> & { exp?: number }): DelegationAssertion & { sig: string } {
  if (!delegationSecretUsable(sessionSecret)) throw new A2AGatewayError(WEAK_SECRET_MESSAGE, 503)
  const full: DelegationAssertion = { ...assertion, exp: assertion.exp ?? Math.floor(Date.now() / 1000) + ASSERTION_TTL_SECONDS }
  return { ...full, sig: assertionHmac(sessionSecret, full) }
}

export function verifyDelegation(sessionSecret: string, value: unknown): DelegationAssertion | null {
  if (!delegationSecretUsable(sessionSecret)) return null
  const parsed = DelegationAssertionSchema.safeParse(value)
  if (!parsed.success) return null
  const { sig, ...assertion } = parsed.data
  if (assertion.exp < Math.floor(Date.now() / 1000)) return null
  const expected = Buffer.from(assertionHmac(sessionSecret, assertion))
  const provided = Buffer.from(sig)
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return null
  return assertion
}

const A2ATaskSchema = z.object({
  id: z.string().min(1),
  status: z.object({ state: z.string() }).optional(),
})

// A gateway serving A2A 0.3 returns the task as the result; one serving 1.0
// (LiteLLM does when the agent card pins protocolVersion 1.0) wraps it in
// result.task and names states TASK_STATE_*.
const A2ATaskResponseSchema = z.object({
  result: z.union([A2ATaskSchema, z.object({ task: A2ATaskSchema })]).optional(),
  error: z.object({ message: z.string() }).partial().optional(),
})

export interface A2ADelegationResult {
  taskId: string
  state?: string
}

/** Send a delegation to the gateway as an A2A message/send and return the created task. */
export async function sendGatewayDelegation(
  gateway: { agentTemplate: string; agentId?: string },
  signed: DelegationAssertion & { sig: string },
  prompt: string,
  request: (path: string, init: RequestInit) => Promise<Response>,
): Promise<A2ADelegationResult> {
  const agent = gateway.agentId ?? gateway.agentTemplate.replaceAll("{botId}", signed.botId)
  let response: Response
  try {
    response = await request(`/a2a/${encodeURIComponent(agent)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: signed.messageId,
        method: "message/send",
        params: {
          message: {
            kind: "message",
            role: "user",
            messageId: signed.messageId,
            parts: [{ kind: "text", text: prompt }],
            metadata: { moyaiDelegation: signed },
          },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new A2AGatewayError("The A2A gateway could not be reached with the caller’s credentials. Check your gateway sign-in and access.", 502)
  }
  let body: unknown
  try { body = await response.json() } catch { body = undefined }
  const parsed = A2ATaskResponseSchema.safeParse(body)
  if (!response.ok || !parsed.success || parsed.data.error || !parsed.data.result) {
    const reason = (parsed.success && parsed.data.error?.message)
      || (!response.ok ? `HTTP ${response.status}` : "unexpected response")
    throw new A2AGatewayError(`The A2A gateway refused the delegation: ${reason}`, 502)
  }
  const task = "task" in parsed.data.result ? parsed.data.result.task : parsed.data.result
  const state = task.status?.state
  return {
    taskId: task.id,
    state: state?.startsWith("TASK_STATE_") ? state.slice("TASK_STATE_".length).toLowerCase().replaceAll("_", "-") : state,
  }
}
