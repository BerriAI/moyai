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
