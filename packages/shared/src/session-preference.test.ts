import assert from "node:assert/strict"
import { test } from "node:test"
import { resolveSessionPreference } from "./session-preference.js"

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
})

test("a saved profile supplies both settings or falls back as a pair", () => {
  const choice = { kind: "profile", id: "review" } as const
  const review = { harnessId: "codex", modelId: "openai/gpt-5" }
  assert.deepEqual(resolveSessionPreference(choice, defaults, enabled, models, { review }), review)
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
