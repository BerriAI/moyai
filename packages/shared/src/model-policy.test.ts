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

it("keeps explicit Messages thinking budgets valid when setting the output ceiling", () => {
  const thinking = { type: "enabled", budget_tokens: 2048 }
  assert.deepEqual(applyModelPolicy("messages", { thinking, max_tokens: 4096 }, { maxOutputTokens: 2048 }),
    { thinking: { type: "enabled", budget_tokens: 2047 }, max_tokens: 2048 })
  assert.deepEqual(applyModelPolicy("messages", { thinking }, { maxOutputTokens: 1025 }),
    { thinking: { type: "enabled", budget_tokens: 1024 }, max_tokens: 1025 })
  assert.deepEqual(applyModelPolicy("messages", { thinking, max_tokens: 4096 }, { maxOutputTokens: 1024 }),
    { thinking: { type: "disabled" }, max_tokens: 1024 })
  assert.deepEqual(applyModelPolicy("messages", { thinking, max_tokens: 4096 }, { maxOutputTokens: 3072 }),
    { thinking, max_tokens: 3072 })
  assert.deepEqual(applyModelPolicy("messages", { thinking, max_tokens: 4096 }, { maxOutputTokens: 4096 }),
    { thinking, max_tokens: 4096 })
  assert.equal(thinking.budget_tokens, 2048)
})

it("applies the Gemini output ceiling without forwarding caller routing fields", () => {
  const path = "gemini/streamGenerateContent"
  const policy = { maxOutputTokens: 2048 }
  const contents = [{ role: "user", parts: [{ text: "hello" }] }]
  const tools = [{ functionDeclarations: [{ name: "lookup" }] }]
  assert.deepEqual(applyModelPolicy(path, { contents, tools, model: "other", api_base: "https://example.test" }, policy),
    { contents, tools, generationConfig: { maxOutputTokens: 2048 } })
  assert.deepEqual(applyModelPolicy(path, { generationConfig: { maxOutputTokens: 4096, temperature: 0.3 } }, policy),
    { generationConfig: { maxOutputTokens: 2048, temperature: 0.3 } })
  assert.deepEqual(applyModelPolicy(path, { generationConfig: { maxOutputTokens: 128 } }, policy),
    { generationConfig: { maxOutputTokens: 128 } })
})
