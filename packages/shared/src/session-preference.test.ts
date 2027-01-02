import assert from "node:assert/strict"
import { test } from "node:test"
import { resolveSessionPreference, workspaceDefaultModel } from "./session-preference.js"

const defaults = { harnessId: "claude-code", modelId: "claude-opus" }
const models = [{ id: "claude-opus" }, { id: "openai/gpt-5" }]
const enabled = (id: string) => ["claude-code", "codex"].includes(id)

test("personal harness and model defaults fill the counterpart independently", () => {
  assert.deepEqual(resolveSessionPreference({ kind: "harness", id: "codex" }, defaults, enabled, models),
    { harnessId: "codex", modelId: "openai/gpt-5" })
  assert.deepEqual(resolveSessionPreference({ kind: "model", id: "openai/gpt-5" }, defaults, enabled, models),
    { harnessId: "claude-code", modelId: "openai/gpt-5" })
  assert.equal(resolveSessionPreference({ kind: "harness", id: "other" }, defaults, enabled, models), undefined)
  assert.equal(resolveSessionPreference({ kind: "model", id: "missing" }, defaults, enabled, models), undefined)
  // The effort saved with a default rides on the harness and model it resolves to.
  assert.deepEqual(resolveSessionPreference({ kind: "model", id: "openai/gpt-5", reasoningEffort: "high" }, defaults, enabled, models),
    { harnessId: "claude-code", modelId: "openai/gpt-5", reasoningEffort: "high" })
})

test("a saved profile supplies both settings or falls back as a pair", () => {
  const choice = { kind: "profile", id: "review" } as const
  const review = { harnessId: "codex", modelId: "openai/gpt-5" }
  assert.deepEqual(resolveSessionPreference(choice, defaults, enabled, models, { review }), review)
  assert.deepEqual(resolveSessionPreference({ ...choice, reasoningEffort: "low" }, defaults, enabled, models, { review }), { ...review, reasoningEffort: "low" })
  assert.equal(resolveSessionPreference(choice, defaults, enabled, models, {}), undefined)
  assert.equal(resolveSessionPreference(choice, defaults, enabled, [], { review }), undefined)
  assert.equal(resolveSessionPreference(choice, defaults, id => id !== "codex", models, { review }), undefined)
})

test("a harness default does not pick an unclassified or non-chat model from a catalog without metadata", () => {
  const choice = { kind: "harness", id: "codex" } as const
  const nonChatModels = [
    { id: "openai/text-embedding-3-small" }, { id: "openai/gpt-4o-audio-preview" }, { id: "unknown-alias" },
  ]
  assert.deepEqual(resolveSessionPreference(choice, defaults, enabled, [...nonChatModels, ...models]),
    { harnessId: "codex", modelId: "openai/gpt-5" })
  assert.deepEqual(resolveSessionPreference(choice, defaults, enabled, [...nonChatModels, { id: "org-router", isAutoRouter: true }]),
    { harnessId: "codex", modelId: "org-router" })
  assert.equal(resolveSessionPreference(choice, defaults, enabled, nonChatModels), undefined)
})

test("Claude Code prefers a Claude chat model with a hyphenated version", () => {
  const organization = { harnessId: "codex", modelId: "openai/gpt-5" }
  for (const id of ["claude-3-5-sonnet", "bedrock/us.anthropic.claude-3-7-sonnet-20250219-v1:0"]) {
    assert.deepEqual(resolveSessionPreference({ kind: "harness", id: "claude-code" }, organization, enabled,
      [{ id: organization.modelId }, { id }]), { harnessId: "claude-code", modelId: id })
  }
})

test("harnesses without a preferred model family retain the harness when an alternate chat model is available", () => {
  const offered = [{ id: "openai/text-embedding-3-small" }, { id: "openai/gpt-5" }]
  for (const harnessId of ["hermes", "opencode", "custom"]) {
    assert.deepEqual(resolveSessionPreference({ kind: "harness", id: harnessId }, defaults, () => true, offered),
      { harnessId, modelId: "openai/gpt-5" })
  }
})

test("a harness default keeps the configured model when it suits the harness, over an earlier catalog entry", () => {
  const catalog = [{ id: "bedrock/ca.anthropic.claude-haiku-5-5" }, { id: "anthropic/claude-fable-5" }, { id: "openai/gpt-5" }]
  const configured = { harnessId: "codex", modelId: "anthropic/claude-fable-5" }
  assert.deepEqual(resolveSessionPreference({ kind: "harness", id: "claude-code" }, configured, enabled, catalog),
    { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" })
  assert.deepEqual(resolveSessionPreference({ kind: "harness", id: "codex" }, configured, enabled, catalog),
    { harnessId: "codex", modelId: "openai/gpt-5" })
  assert.deepEqual(resolveSessionPreference({ kind: "harness", id: "claude-code" }, { ...configured, modelId: "anthropic/gone" }, enabled, catalog),
    { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" })
})

test("a fallback skips geo-prefixed Bedrock routes the gateway's region may not serve", () => {
  const choice = { kind: "harness", id: "claude-code" } as const
  const gone = { harnessId: "codex", modelId: "anthropic/gone" }
  const catalog = [
    { id: "bedrock/ca.anthropic.claude-haiku-5-5" },
    { id: "bedrock/eu.anthropic.claude-sonnet-5" },
    { id: "bedrock/anthropic.claude-haiku-5-5" },
  ]
  assert.deepEqual(resolveSessionPreference(choice, gone, enabled, catalog),
    { harnessId: "claude-code", modelId: "bedrock/anthropic.claude-haiku-5-5" })
  assert.deepEqual(resolveSessionPreference(choice, gone, enabled, [...catalog.slice(0, 2), { id: "bedrock/global.anthropic.claude-haiku-5-5" }]),
    { harnessId: "claude-code", modelId: "bedrock/global.anthropic.claude-haiku-5-5" })
  // With only geo-prefixed candidates, the first is still better than no model at all.
  assert.deepEqual(resolveSessionPreference(choice, gone, enabled, catalog.slice(0, 2)),
    { harnessId: "claude-code", modelId: "bedrock/ca.anthropic.claude-haiku-5-5" })
  // A global. profile beats a bare foundation-model id, which fails for profile-only models.
  assert.deepEqual(resolveSessionPreference(choice, gone, enabled,
    [{ id: "bedrock/anthropic.claude-haiku-5-5" }, { id: "bedrock/global.anthropic.claude-haiku-5-5" }]),
    { harnessId: "claude-code", modelId: "bedrock/global.anthropic.claude-haiku-5-5" })
  // converse/ and invoke/ routes carry the same geography constraint.
  assert.deepEqual(resolveSessionPreference(choice, gone, enabled,
    [{ id: "bedrock/converse/ca.anthropic.claude-haiku-5-5" }, { id: "bedrock/invoke/eu.anthropic.claude-sonnet-5" }, { id: "anthropic/claude-fable-5" }]),
    { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" })
})

test("a pair default keeps its harness and model together, and yields when either is unavailable", () => {
  const choice = { kind: "pair", harnessId: "claude-code", modelId: "openai/gpt-5" } as const
  assert.deepEqual(resolveSessionPreference(choice, defaults, enabled, models), { harnessId: "claude-code", modelId: "openai/gpt-5" })
  assert.deepEqual(resolveSessionPreference({ ...choice, reasoningEffort: "high" }, defaults, enabled, models), { harnessId: "claude-code", modelId: "openai/gpt-5", reasoningEffort: "high" })
  assert.equal(resolveSessionPreference(choice, defaults, id => id !== "claude-code", models), undefined)
  assert.equal(resolveSessionPreference(choice, defaults, enabled, []), undefined)
})


test("mixed local model catalogs keep native and gateway preferences within their harnesses", () => {
  const mixed = [{ id: "native-default", harnessIds: ["claude-code"] }, { id: "openai/gpt-5", harnessIds: ["codex"] }]
  const defaults = { harnessId: "codex", modelId: "openai/gpt-5" }
  assert.deepEqual(resolveSessionPreference({ kind: "harness", id: "claude-code" }, defaults, () => true, mixed),
    { harnessId: "claude-code", modelId: "native-default" })
  assert.deepEqual(resolveSessionPreference({ kind: "harness", id: "codex" }, { harnessId: "claude-code", modelId: "native-default" }, () => true, mixed), defaults)
  assert.equal(resolveSessionPreference({ kind: "pair", harnessId: "codex", modelId: "native-default" }, defaults, () => true, mixed), undefined)
  assert.equal(resolveSessionPreference({ kind: "model", id: "native-default" }, defaults, () => true, mixed), undefined)
  assert.equal(resolveSessionPreference({ kind: "profile", id: "wrong" }, defaults, () => true, mixed,
    { wrong: { harnessId: "claude-code", modelId: "openai/gpt-5" } }), undefined)
  assert.equal(resolveSessionPreference({ kind: "harness", id: "hermes" }, defaults, () => true, mixed), undefined)
})

test("a workspace default resolves the same way for any catalog order", () => {
  const codex = ["openai/gpt-5", "openai/gpt-6.2-sol", "anthropic/claude-opus-5"].map(id => ({ id, harnessIds: ["codex", "hermes"] }))
  const models = [{ id: "native-default", harnessIds: ["claude-code"] }, ...codex]
  assert.equal(workspaceDefaultModel("native-default", "claude-code", models), "native-default")
  assert.equal(workspaceDefaultModel("native-default", "codex", models), "openai/gpt-6.2-sol")
  assert.equal(workspaceDefaultModel("native-default", "codex", models.toReversed()), "openai/gpt-6.2-sol")
  assert.ok(workspaceDefaultModel("native-default", "hermes", models))
  assert.equal(workspaceDefaultModel("native-default", "codex", []), undefined)
  // Hosted workspaces run their configured model on every harness.
  assert.equal(workspaceDefaultModel("anthropic/claude-opus-5", "codex", [{ id: "openai/gpt-5" }]), "anthropic/claude-opus-5")
})
