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

it("replaces the request's own effort when the policy pins one", () => {
  const policy = { reasoningEffort: "high", reasoningEffortPinned: true } as const
  assert.deepEqual(applyModelPolicy("chat/completions", { reasoning_effort: "low" }, policy),
    { reasoning_effort: "high" })
  assert.deepEqual(applyModelPolicy("chat/completions", {}, policy), { reasoning_effort: "high" })
  assert.deepEqual(applyModelPolicy("responses", { reasoning: { effort: "low", summary: "auto" } }, policy),
    { reasoning: { effort: "high", summary: "auto" } })
  assert.deepEqual(applyModelPolicy("messages", { thinking: { type: "enabled", budget_tokens: 2048 } },
    { ...policy, adaptiveThinking: true }),
  { thinking: { type: "adaptive" }, output_config: { effort: "high" } })
  assert.deepEqual(applyModelPolicy("messages",
    { thinking: { type: "adaptive" }, output_config: { effort: "low", format: { type: "text" } } },
    { ...policy, adaptiveThinking: true }),
  { thinking: { type: "adaptive" }, output_config: { effort: "high", format: { type: "text" } } })
  // Without adaptive thinking there is no Messages effort parameter to pin.
  const enabled = { thinking: { type: "enabled", budget_tokens: 2048 } }
  assert.deepEqual(applyModelPolicy("messages", enabled, policy), enabled)
})

it("defaults effort for explicit adaptive Messages thinking without replacing the output config", () => {
  const policy = { reasoningEffort: "medium", adaptiveThinking: true } as const
  const thinking = { type: "adaptive" }
  const format = { type: "json_schema", schema: { type: "object" } }
  const output_config = { format }
  assert.deepEqual(applyModelPolicy("messages", { thinking }, policy),
    { thinking, output_config: { effort: "medium" } })
  assert.deepEqual(applyModelPolicy("messages", { thinking, output_config }, policy),
    { thinking, output_config: { format, effort: "medium" } })
  assert.deepEqual(output_config, { format })
})

it("leaves caller effort and non-adaptive or invalid Messages settings alone", () => {
  const policy = { reasoningEffort: "medium", adaptiveThinking: true } as const
  const thinking = { type: "adaptive" }
  for (const body of [
    { thinking, output_config: { effort: "high" } },
    { thinking, output_config: { effort: undefined } },
    { thinking, output_config: null },
    { thinking, output_config: [] },
    { thinking, output_config: undefined },
    { thinking: { type: "disabled" } },
    { thinking: { type: "enabled", budget_tokens: 2048 } },
    { thinking: Object.assign([], thinking) },
    { output_config: {} },
  ]) {
    assert.deepEqual(applyModelPolicy("messages", body, policy), body)
  }
  assert.deepEqual(applyModelPolicy("messages", { thinking }, { reasoningEffort: "medium" }), { thinking })
  assert.deepEqual(applyModelPolicy("messages", { thinking }, { adaptiveThinking: true }), { thinking })
  assert.deepEqual(applyModelPolicy("messages/count_tokens", { thinking }, policy), { thinking })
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
