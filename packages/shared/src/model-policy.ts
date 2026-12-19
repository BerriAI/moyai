import { z } from "zod"

export const EffortSchema = z.enum(["low", "medium", "high", "max"])
export type Effort = z.infer<typeof EffortSchema>

export const ModelPolicySchema = z.object({
  maxOutputTokens: z.number().int().positive().optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  // Unlike the metadata default, a user choice takes precedence over adapter defaults.
  selectedEffort: EffortSchema.optional(),
  adaptiveThinking: z.literal(true).optional(),
})
export type ModelPolicy = z.infer<typeof ModelPolicySchema>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function applyModelPolicy(path: string, body: Record<string, unknown>, policy?: ModelPolicy) {
  const effort = policy?.selectedEffort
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
    if (effort) {
      const generation = isPlainRecord(next.generationConfig) ? next.generationConfig : {}
      const thinking = isPlainRecord(generation.thinkingConfig) ? generation.thinkingConfig : {}
      const { thinkingBudget: _, ...rest } = thinking
      const thinkingLevel = effort === "max" ? "HIGH" : effort.toUpperCase()
      next.generationConfig = { ...generation, thinkingConfig: { ...rest, thinkingLevel } }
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
      const field = path === "chat/completions" && !policy.reasoningEffort && !effort ? "max_tokens" : outputFields[0]
      next[field] = policy.maxOutputTokens
    } else {
      for (const field of outputFields) {
        const value = next[field]
        if (typeof value === "number" && value > policy.maxOutputTokens) next[field] = policy.maxOutputTokens
      }
    }
  }
  if (!effort && path === "messages" && next.max_tokens !== body.max_tokens && typeof next.max_tokens === "number") {
    const thinking = next.thinking
    if (thinking && typeof thinking === "object" && "type" in thinking && thinking.type === "enabled"
      && "budget_tokens" in thinking && typeof thinking.budget_tokens === "number" && thinking.budget_tokens >= next.max_tokens) {
      const budget = next.max_tokens - 1
      next.thinking = budget >= 1024 ? { ...thinking, budget_tokens: budget } : { type: "disabled" }
    }
  }
  if (effort) {
    const openAI = effort === "max" ? "xhigh" : effort
    if (path === "chat/completions") next.reasoning_effort = openAI
    if (path === "responses") {
      next.reasoning = { ...(isPlainRecord(next.reasoning) ? next.reasoning : {}), effort: openAI }
    }
    if (path === "messages") {
      const thinking = isPlainRecord(next.thinking) ? next.thinking : {}
      if (thinking.type === "enabled" && !policy.adaptiveThinking) {
        const budget = { low: 1024, medium: 4096, high: 8192, max: 16384 }[effort]
        const limit = typeof next.max_tokens === "number" ? next.max_tokens - 1 : budget
        next.thinking = limit < 1024 ? { type: "disabled" } : { ...thinking, budget_tokens: Math.min(limit, budget) }
      } else {
        next.thinking = thinking.type === "adaptive" ? thinking : { type: "adaptive" }
        next.output_config = { ...(isPlainRecord(next.output_config) ? next.output_config : {}), effort }
      }
    }
    return next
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
