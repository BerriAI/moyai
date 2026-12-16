import assert from "node:assert/strict"
import test from "node:test"
import { modelForHarness, sortModels } from "../src/modelSelection.js"

test("ranks direct first-party Claude models ahead of Bedrock regional variants", () => {
  const models = [
    { id: "bedrock/us.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "bedrock/us-gov.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "bedrock/global.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "bedrock/eu.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "anthropic/claude-fable-5-2", provider: "anthropic" },
    { id: "anthropic/claude-fable-5", provider: "anthropic" },
    { id: "anthropic/claude-opus-4-7", provider: "anthropic" },
    { id: "anthropic/claude-sonnet-4-6", provider: "anthropic" },
    { id: "openai/gpt-6.2-sol", provider: "openai" },
    { id: "openai/tts-1-hd-1106", provider: "openai" },
    { id: "openai/whisper-1", provider: "openai" },
  ]
  const sorted = sortModels(models)
  assert.equal(sorted[0]?.id, "anthropic/claude-fable-5")
  assert.equal(modelForHarness(sorted, "claude-code"), "anthropic/claude-fable-5")
  assert.equal(modelForHarness(sorted, "codex"), "openai/gpt-6.2-sol")
  assert.ok(
    sorted.findIndex((m) => m.id === "anthropic/claude-fable-5-2") <
      sorted.findIndex((m) => m.id === "bedrock/us.anthropic.claude-fable-5-2"),
    "direct Anthropic Fable models should rank above Bedrock Fable models",
  )
  assert.ok(
    sorted.findIndex((m) => m.id === "openai/tts-1-hd-1106") >= sorted.length - 2,
    "provider-prefixed non-chat models should sort to the bottom",
  )
})

test("prefers Bedrock Fable 5 over other families when no direct Fable 5 is available", () => {
  const models = [
    { id: "anthropic/claude-opus-4-7", provider: "anthropic" },
    { id: "openai/gpt-6.2-sol", provider: "openai" },
    { id: "bedrock/us.anthropic.claude-fable-5", provider: "bedrock" },
    { id: "bedrock/global.anthropic.claude-fable-5", provider: "bedrock" },
  ]
  const sorted = sortModels(models)
  assert.equal(sorted[0]?.id, "bedrock/global.anthropic.claude-fable-5")
  assert.equal(modelForHarness(sorted, "claude-code"), sorted[0]?.id)
})

test("returns no Claude model if the catalog is empty or has no compatible models", () => {
  assert.equal(modelForHarness(sortModels([]), "claude-code"), undefined)
  assert.equal(modelForHarness(sortModels([{ id: "openai/gpt-6.2-sol" }]), "claude-code"), undefined)
})

test("falls back cleanly to global/us Bedrock models when no direct Anthropic models exist", () => {
  const models = [
    { id: "bedrock/us-gov.anthropic.claude-opus-5", provider: "bedrock" },
    { id: "bedrock/eu.anthropic.claude-opus-5", provider: "bedrock" },
    { id: "bedrock/global.anthropic.claude-opus-5", provider: "bedrock" },
    { id: "bedrock/us.anthropic.claude-opus-5", provider: "bedrock" },
  ]
  const sorted = sortModels(models)
  assert.equal(sorted[0]?.id, "bedrock/global.anthropic.claude-opus-5")
  assert.equal(sorted[1]?.id, "bedrock/us.anthropic.claude-opus-5")
})
