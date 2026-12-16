import assert from "node:assert/strict"
import { it } from "node:test"
import { applyModelPolicy } from "./model-policy.js"

it("uses the endpoint's reasoning and output parameters, preserving overrides below the model ceiling", () => {
  const policy = { reasoningEffort: "medium", maxOutputTokens: 2048 } as const
  assert.deepEqual(applyModelPolicy("chat/completions", {}, policy),
    { reasoning_effort: "medium", max_completion_tokens: 2048 })
  assert.deepEqual(applyModelPolicy("chat/completions", { reasoning_effort: "none", max_tokens: 4096 }, policy),
    { reasoning_effort: "none", max_tokens: 2048 })
  assert.deepEqual(applyModelPolicy("responses", { reasoning: { effort: "high" }, max_output_tokens: 128 }, policy),
    { reasoning: { effort: "high" }, max_output_tokens: 128 })
  assert.deepEqual(applyModelPolicy("messages", { thinking: { type: "disabled" }, max_tokens: 4096 }, policy),
    { thinking: { type: "disabled" }, max_tokens: 2048 })
  assert.deepEqual(applyModelPolicy("messages", {}, { ...policy, adaptiveThinking: true }),
    { thinking: { type: "adaptive" }, output_config: { effort: "medium" }, max_tokens: 2048 })
  assert.deepEqual(applyModelPolicy("chat/completions", {}, { maxOutputTokens: 2048 }), { max_tokens: 2048 })
  assert.deepEqual(applyModelPolicy("messages/count_tokens", { model: "test" }, policy), { model: "test" })
  const untouched = { reasoning_effort: "low" }
  assert.equal(applyModelPolicy("chat/completions", untouched), untouched)
})
