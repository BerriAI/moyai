import { createHmac, timingSafeEqual } from "node:crypto"
import { z } from "zod"
import type { A2AGatewayOptionsInput, A2AGatewayOptionsView } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"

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

function validBaseUrl(value: string): boolean {
  let url: URL
  try { url = new URL(value) } catch { return false }
  return (url.protocol === "http:" || url.protocol === "https:")
    && !url.username && !url.password && !url.search && !url.hash
}

const AgentTemplateSchema = z.string().trim().min(1).max(256)
  .refine(value => value.includes("{botId}"), "The agent template must contain a {botId} placeholder.")
  .refine(value => /^[\w.{}-]+$/.test(value), "The agent template may only use letters, digits, '.', '_', '-' and the {botId} placeholder.")

export const A2AGatewayOptionsInputSchema = z.object({
  url: z.string().trim().max(2048).nullable().optional(),
  agentTemplate: AgentTemplateSchema.nullable().optional(),
  apiKey: z.string().max(16_384).nullable().optional(),
}).strict()

const StoredSchema = z.object({
  url: z.string().optional(),
  agentTemplate: z.string().optional(),
  apiKeySealed: z.string().optional(),
})

type Stored = z.infer<typeof StoredSchema>

export interface EffectiveA2AGateway {
  url: string
  agentTemplate: string
  apiKey?: string
}

/**
 * Admin-configured LiteLLM A2A gateway. When set, bot-to-bot delegation is
 * sent to the gateway as an A2A message/send instead of being started
 * in-process, so gateway policy (keys, budgets, guardrails, logging) applies.
 */
export class A2AGatewayOptions {
  private readonly box: SecretBox

  constructor(private readonly config: AppConfig, private readonly store: Store) {
    this.box = new SecretBox(config.sessionSecret, "moyai-a2a-gateway-v1")
  }

  private parseStored(value: Record<string, unknown> | undefined): Stored {
    if (!value) return {}
    const parsed = StoredSchema.safeParse(value)
    return parsed.success ? parsed.data : {}
  }

  /** The configured gateway, or null when bot-to-bot delegation stays in-process. */
  async current(): Promise<EffectiveA2AGateway | null> {
    const stored = this.parseStored((await this.store.getSetting(A2A_GATEWAY_OPTIONS_KEY))?.value)
    if (!stored.url) return null
    const apiKey = this.box.open<{ key?: string }>(A2A_GATEWAY_OPTIONS_KEY, stored.apiKeySealed)?.key
    return {
      url: stored.url,
      agentTemplate: stored.agentTemplate ?? DEFAULT_AGENT_TEMPLATE,
      ...(apiKey ? { apiKey } : {}),
    }
  }

  async view(): Promise<A2AGatewayOptionsView> {
    const row = await this.store.getSetting(A2A_GATEWAY_OPTIONS_KEY)
    const stored = this.parseStored(row?.value)
    return {
      url: stored.url ?? null,
      agentTemplate: stored.agentTemplate ?? DEFAULT_AGENT_TEMPLATE,
      hasApiKey: Boolean(stored.apiKeySealed),
      updatedAt: row?.updatedAt ?? null,
    }
  }

  async save(raw: A2AGatewayOptionsInput): Promise<A2AGatewayOptionsView> {
    const parsed = A2AGatewayOptionsInputSchema.safeParse(raw)
    if (!parsed.success) {
      throw new A2AGatewayError(parsed.error.issues[0]?.message ?? "Invalid A2A gateway options.")
    }
    const input = parsed.data
    await this.store.withDirectoryLock(async tx => {
      const next: Stored = { ...this.parseStored((await tx.getSetting(A2A_GATEWAY_OPTIONS_KEY))?.value) }
      if (input.url !== undefined) {
        if (input.url === null || input.url === "") delete next.url
        else {
          if (!validBaseUrl(input.url)) {
            throw new A2AGatewayError("The A2A gateway URL must be an HTTP or HTTPS base URL without credentials, query or fragment.")
          }
          next.url = input.url.replace(/\/+$/, "")
        }
      }
      if (input.agentTemplate !== undefined) {
        if (input.agentTemplate === null) delete next.agentTemplate
        else next.agentTemplate = input.agentTemplate
      }
      if (input.apiKey !== undefined) {
        if (input.apiKey === null || input.apiKey.trim() === "") delete next.apiKeySealed
        else next.apiKeySealed = this.box.seal(A2A_GATEWAY_OPTIONS_KEY, { key: input.apiKey.trim() })
      }
      const empty = !next.url && !next.agentTemplate && !next.apiKeySealed
      await tx.putSetting(A2A_GATEWAY_OPTIONS_KEY, empty ? null : next)
    })
    return this.view()
  }

  async reset(): Promise<A2AGatewayOptionsView> {
    await this.store.withDirectoryLock(async tx => {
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
  const full: DelegationAssertion = { ...assertion, exp: assertion.exp ?? Math.floor(Date.now() / 1000) + ASSERTION_TTL_SECONDS }
  return { ...full, sig: assertionHmac(sessionSecret, full) }
}

export function verifyDelegation(sessionSecret: string, value: unknown): DelegationAssertion | null {
  const parsed = DelegationAssertionSchema.safeParse(value)
  if (!parsed.success) return null
  const { sig, ...assertion } = parsed.data
  if (assertion.exp < Math.floor(Date.now() / 1000)) return null
  const expected = Buffer.from(assertionHmac(sessionSecret, assertion))
  const provided = Buffer.from(sig)
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return null
  return assertion
}

const A2ATaskResponseSchema = z.object({
  result: z.object({
    id: z.string().min(1),
    status: z.object({ state: z.string() }).optional(),
  }).optional(),
  error: z.object({ message: z.string() }).partial().optional(),
})

export interface A2ADelegationResult {
  taskId: string
  state?: string
}

/** Send a delegation to the gateway as an A2A message/send and return the created task. */
export async function sendGatewayDelegation(
  gateway: EffectiveA2AGateway,
  signed: DelegationAssertion & { sig: string },
  prompt: string,
  fetchImpl: typeof fetch = fetch,
): Promise<A2ADelegationResult> {
  const agent = gateway.agentTemplate.replaceAll("{botId}", signed.botId)
  let response: Response
  try {
    response = await fetchImpl(`${gateway.url}/a2a/${agent}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(gateway.apiKey ? { authorization: `Bearer ${gateway.apiKey}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: signed.messageId,
        method: "message/send",
        params: {
          message: {
            messageId: signed.messageId,
            parts: [{ kind: "text", text: prompt }],
            metadata: { moyaiDelegation: signed },
          },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new A2AGatewayError(`The A2A gateway could not be reached: ${error instanceof Error ? error.message : String(error)}`, 502)
  }
  let body: unknown
  try { body = await response.json() } catch { body = undefined }
  const parsed = A2ATaskResponseSchema.safeParse(body)
  if (!response.ok || !parsed.success || parsed.data.error || !parsed.data.result) {
    const reason = (parsed.success && parsed.data.error?.message)
      || (!response.ok ? `HTTP ${response.status}` : "unexpected response")
    throw new A2AGatewayError(`The A2A gateway refused the delegation: ${reason}`, 502)
  }
  return { taskId: parsed.data.result.id, state: parsed.data.result.status?.state }
}
