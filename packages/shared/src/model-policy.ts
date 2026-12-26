import { z } from "zod"

/** Effort levels in ascending order, used to sort and render pickers consistently. */
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS)
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>

export const ModelPolicySchema = z.object({
  maxOutputTokens: z.number().int().positive().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  // A person's explicit per-session choice: replaces the effort a harness sets
  // on its own requests, instead of only filling it in when absent.
  reasoningEffortPinned: z.literal(true).optional(),
  adaptiveThinking: z.literal(true).optional(),
  // The model can reason. Only needed when the policy has no effort to show it.
  reasoning: z.literal(true).optional(),
})
export type ModelPolicy = z.infer<typeof ModelPolicySchema>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

type Fields = Record<string, unknown>

interface Endpoint {
  /** Output limit fields. When a request has none, reasoning models get the first and other models the last. */
  limits: readonly string[]
  /** The effort a request already names. */
  named: (body: Fields) => unknown
  /** The fields that ask for an effort, keeping what the request already says beside it. */
  effort: (level: ReasoningEffort, body: Fields, policy: ModelPolicy) => Fields
  /** Last changes to a request, given what the caller sent. */
  finish?: (next: Fields, sent: Fields, policy: ModelPolicy) => Fields
}

const ENDPOINTS: ReadonlyMap<string, Endpoint> = new Map<string, Endpoint>([
  ["chat/completions", {
    limits: ["max_completion_tokens", "max_tokens"],
    named: body => body.reasoning_effort,
    effort: level => ({ reasoning_effort: level }),
  }],
  ["responses", {
    limits: ["max_output_tokens"],
    named: body => plainRecord(body.reasoning).effort,
    effort: (level, body) => ({ reasoning: { ...plainRecord(body.reasoning), effort: level } }),
  }],
  ["messages", {
    limits: ["max_tokens"],
    named: body => plainRecord(body.output_config).effort,
    effort: (level, body, policy) => policy.adaptiveThinking
      ? { thinking: { type: "adaptive" }, output_config: { ...plainRecord(body.output_config), effort: level } } : {},
    finish: claudeThinking,
  }],
])

/** A request with any of these already says how much to think. */
const EFFORT_FIELDS = ["reasoning_effort", "reasoning", "thinking", "output_config"]

/** Whether a path, such as `chat/completions`, takes a chat request. */
export function isChatEndpoint(path: string): boolean {
  return ENDPOINTS.has(path)
}

/** The effort a chat request names, if it is one Moyai knows. */
export function requestedEffort(path: string, body: Fields): ReasoningEffort | "none" | undefined {
  return ReasoningEffortSchema.or(z.literal("none")).safeParse(ENDPOINTS.get(path)?.named(body)).data
}

export function applyModelPolicy(path: string, body: Fields, policy?: ModelPolicy): Fields {
  if (path === "gemini/streamGenerateContent") return geminiRequest(body, policy)
  const endpoint = ENDPOINTS.get(path)
  if (!policy || !endpoint) return body
  const { reasoningEffort: level, reasoningEffortPinned: pinned } = policy
  const setEffort = level && (pinned || !EFFORT_FIELDS.some(field => field in body))
  const next = {
    ...body,
    ...outputLimits(endpoint, body, policy),
    ...(setEffort && endpoint.effort(level, body, policy)),
  }
  return { ...next, ...endpoint.finish?.(next, body, policy) }
}

function outputLimits({ limits }: Endpoint, body: Fields, policy: ModelPolicy): Fields {
  const max = policy.maxOutputTokens
  if (!max) return {}
  const present = limits.filter(field => field in body)
  if (!present.length) return { [limits.at(policy.reasoningEffort || policy.reasoning ? 0 : -1)!]: max }
  return Object.fromEntries(present.filter(field => {
    const value = body[field]
    return typeof value === "number" && value > max
  }).map(field => [field, max]))
}

function claudeThinking(next: Fields, sent: Fields, policy: ModelPolicy): Fields {
  const { max_tokens: max, output_config: config } = next
  const thinking = plainRecord(next.thinking)
  const { type, budget_tokens: budget } = thinking
  // A thinking budget has to stay below an output limit that was just lowered.
  if (type === "enabled" && max !== sent.max_tokens && typeof max === "number" && typeof budget === "number" && budget >= max) {
    return { thinking: max > 1024 ? { ...thinking, budget_tokens: max - 1 } : { type: "disabled" } }
  }
  // Adaptive thinking without a level gets the policy's.
  if (type === "adaptive" && policy.adaptiveThinking && policy.reasoningEffort
    && (!("output_config" in next) || (isPlainRecord(config) && !("effort" in config)))) {
    return { output_config: { ...plainRecord(config), effort: policy.reasoningEffort } }
  }
  return {}
}

function geminiRequest(body: Fields, policy?: ModelPolicy): Fields {
  const next = Object.fromEntries(["contents", "tools", "toolConfig", "safetySettings", "systemInstruction",
    "generationConfig", "cachedContent", "labels"].filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]))
  const max = policy?.maxOutputTokens
  const config = next.generationConfig
  if (!max || (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config)))) return next
  const generation = config as Fields | undefined
  const value = generation?.maxOutputTokens
  if (value !== undefined && !(typeof value === "number" && value > max)) return next
  return { ...next, generationConfig: { ...generation, maxOutputTokens: max } }
}

function plainRecord(value: unknown): Fields {
  return isPlainRecord(value) ? value : {}
}
