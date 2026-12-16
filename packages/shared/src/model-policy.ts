import { z } from "zod"

export const ModelPolicySchema = z.object({
  maxOutputTokens: z.number().int().positive().optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  adaptiveThinking: z.literal(true).optional(),
})
export type ModelPolicy = z.infer<typeof ModelPolicySchema>

export function applyModelPolicy(path: string, body: Record<string, unknown>, policy?: ModelPolicy) {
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
  if (policy.reasoningEffort && !["reasoning_effort", "reasoning", "thinking", "output_config"].some(field => field in next)) {
    if (path === "chat/completions") next.reasoning_effort = policy.reasoningEffort
    if (path === "responses") next.reasoning = { effort: policy.reasoningEffort }
    if (path === "messages" && policy.adaptiveThinking) {
      next.thinking = { type: "adaptive" }
      next.output_config = { effort: policy.reasoningEffort }
    }
  }
  return next
}
