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
})
export type ModelPolicy = z.infer<typeof ModelPolicySchema>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

interface Endpoint {
  /** Output limit fields. When a request has none, reasoning models get the first and other models the last. */
  limits: readonly string[]
  /** The fields that ask for an effort, keeping what the request already says beside it. */
  effort: (level: ReasoningEffort, body: Record<string, unknown>, policy: ModelPolicy) => Record<string, unknown>
}

const ENDPOINTS: ReadonlyMap<string, Endpoint> = new Map<string, Endpoint>([
  ["chat/completions", {
    limits: ["max_completion_tokens", "max_tokens"],
    effort: level => ({ reasoning_effort: level }),
  }],
  ["responses", {
    limits: ["max_output_tokens"],
    effort: (level, body) => ({ reasoning: { ...plainRecord(body.reasoning), effort: level } }),
  }],
  ["messages", {
    limits: ["max_tokens"],
    effort: (level, body, policy) => policy.adaptiveThinking
      ? { thinking: { type: "adaptive" }, output_config: { ...plainRecord(body.output_config), effort: level } } : {},
  }],
])

/** A request with any of these already says how much to think. */
const EFFORT_FIELDS = ["reasoning_effort", "reasoning", "thinking", "output_config"]

function plainRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {}
}

export function applyModelPolicy(path: string, body: Record<string, unknown>, policy?: ModelPolicy) {
  if (path === "gemini/streamGenerateContent") return geminiRequest(body, policy)
  const endpoint = ENDPOINTS.get(path)
  if (!policy || !endpoint) return body
  const limited = { ...body, ...outputLimits(endpoint, body, policy) }
  const next = path === "messages" ? { ...limited, ...thinkingWithin(limited, body) } : limited
  const level = policy.reasoningEffort
  if (!level) return next
  if (policy.reasoningEffortPinned || !EFFORT_FIELDS.some(field => field in next)) {
    return { ...next, ...endpoint.effort(level, next, policy) }
  }
  return path === "messages" && policy.adaptiveThinking ? { ...next, ...adaptiveEffort(next, level) } : next
}

function outputLimits({ limits }: Endpoint, body: Record<string, unknown>, policy: ModelPolicy): Record<string, unknown> {
  const max = policy.maxOutputTokens
  if (!max) return {}
  const present = limits.filter(field => field in body)
  if (!present.length) return { [limits.at(policy.reasoningEffort ? 0 : -1)!]: max }
  return Object.fromEntries(present.filter(field => {
    const value = body[field]
    return typeof value === "number" && value > max
  }).map(field => [field, max]))
}

/** Shrinks a thinking budget that no longer fits after the output limit was lowered. */
function thinkingWithin(next: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown> {
  const { thinking, max_tokens: max } = next
  if (max === body.max_tokens || typeof max !== "number") return {}
  if (!thinking || typeof thinking !== "object" || !("type" in thinking) || thinking.type !== "enabled"
    || !("budget_tokens" in thinking) || typeof thinking.budget_tokens !== "number" || thinking.budget_tokens < max) return {}
  const budget = max - 1
  return { thinking: budget >= 1024 ? { ...thinking, budget_tokens: budget } : { type: "disabled" } }
}

/** Adaptive thinking without a level gets the policy's. */
function adaptiveEffort(next: Record<string, unknown>, level: ReasoningEffort): Record<string, unknown> {
  const { thinking, output_config: config } = next
  if (!isPlainRecord(thinking) || thinking.type !== "adaptive") return {}
  if ("output_config" in next && (!isPlainRecord(config) || "effort" in config)) return {}
  return { output_config: { ...plainRecord(config), effort: level } }
}

function geminiRequest(body: Record<string, unknown>, policy?: ModelPolicy): Record<string, unknown> {
  const next = Object.fromEntries(["contents", "tools", "toolConfig", "safetySettings", "systemInstruction",
    "generationConfig", "cachedContent", "labels"].filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]))
  const max = policy?.maxOutputTokens
  const config = next.generationConfig
  if (!max || (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config)))) return next
  const generation = config as Record<string, unknown> | undefined
  const value = generation?.maxOutputTokens
  if (value !== undefined && !(typeof value === "number" && value > max)) return next
  return { ...next, generationConfig: { ...generation, maxOutputTokens: max } }
}
