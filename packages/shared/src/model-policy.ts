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

export function applyModelPolicy(path: string, body: Record<string, unknown>, policy?: ModelPolicy) {
  if (path === "gemini/streamGenerateContent") {
    const next = Object.fromEntries(["contents", "tools", "toolConfig", "safetySettings", "systemInstruction",
      "generationConfig", "cachedContent", "labels"].filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]))
    if (policy?.maxOutputTokens) {
      const config = next.generationConfig
      if (config === undefined || (config && typeof config === "object" && !Array.isArray(config))) {
        const generation = config as Record<string, unknown> | undefined
        const value = generation?.maxOutputTokens
        if (value === undefined || (typeof value === "number" && value > policy.maxOutputTokens)) {
          next.generationConfig = { ...generation, maxOutputTokens: policy.maxOutputTokens }
        }
      }
    }
    return next
  }
  if (!policy) return body
  const next = { ...body }
  const outputFields = path === "chat/completions" ? ["max_completion_tokens", "max_tokens"]
    : path === "responses" ? ["max_output_tokens"]
      : path === "messages" ? ["max_tokens"] : []
  if (policy.maxOutputTokens && outputFields.length) {
    if (!outputFields.some(field => field in next)) {
      const field = path === "chat/completions" && !policy.reasoningEffort ? "max_tokens" : outputFields[0]
      next[field] = policy.maxOutputTokens
    } else {
      for (const field of outputFields) {
        const value = next[field]
        if (typeof value === "number" && value > policy.maxOutputTokens) next[field] = policy.maxOutputTokens
      }
    }
  }
  if (path === "messages" && next.max_tokens !== body.max_tokens && typeof next.max_tokens === "number") {
    const thinking = next.thinking
    if (thinking && typeof thinking === "object" && "type" in thinking && thinking.type === "enabled"
      && "budget_tokens" in thinking && typeof thinking.budget_tokens === "number" && thinking.budget_tokens >= next.max_tokens) {
      const budget = next.max_tokens - 1
      next.thinking = budget >= 1024 ? { ...thinking, budget_tokens: budget } : { type: "disabled" }
    }
  }
  if (policy.reasoningEffort && policy.reasoningEffortPinned) {
    if (path === "chat/completions") next.reasoning_effort = policy.reasoningEffort
    if (path === "responses") next.reasoning = { ...(isPlainRecord(next.reasoning) ? next.reasoning : {}), effort: policy.reasoningEffort }
    if (path === "messages" && policy.adaptiveThinking) {
      next.thinking = { type: "adaptive" }
      next.output_config = { ...(isPlainRecord(next.output_config) ? next.output_config : {}), effort: policy.reasoningEffort }
    }
  }
  if (policy.reasoningEffort && !["reasoning_effort", "reasoning", "thinking", "output_config"].some(field => field in next)) {
    if (path === "chat/completions") next.reasoning_effort = policy.reasoningEffort
    if (path === "responses") next.reasoning = { effort: policy.reasoningEffort }
    if (path === "messages" && policy.adaptiveThinking) {
      next.thinking = { type: "adaptive" }
      next.output_config = { effort: policy.reasoningEffort }
    }
  }
  if (path === "messages" && policy.reasoningEffort && policy.adaptiveThinking
    && isPlainRecord(next.thinking) && next.thinking.type === "adaptive") {
    const config = next.output_config
    if (!("output_config" in next) || (isPlainRecord(config) && !("effort" in config))) {
      next.output_config = { ...(isPlainRecord(config) ? config : {}), effort: policy.reasoningEffort }
    }
  }
  return next
}
