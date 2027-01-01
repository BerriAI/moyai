import assert from "node:assert/strict"
import test from "node:test"
import { NATIVE_DEFAULT_MODEL } from "@moyai/shared"
import { modelBrand } from "../src/modelBrand.js"

test("a model shows the logo of the gateway provider in its prefix", () => {
  const brands = {
    "anthropic/claude-opus-latest": "claude",
    "openai/gpt-6-sol": "openai",
    "chatgpt/gpt-6-astra": "openai",
    "gemini/gemini-3-pro": "gemini",
    // The provider serving the model, not the maker named in the model.
    "bedrock/anthropic.claude-3-7-sonnet-20250219-v1:0": "aws",
    "Vertex_AI/claude-opus-latest": "googlecloud",
    "openai/Qwen/Qwen3-ASR-1.7B": "openai",
    "replicate/meta/codellama-13b": "replicate",
    // No prefix, or one we ship no logo for: no guessing from the model name.
    "claude-auto": undefined,
    "gpt-6-sol": undefined,
    "team/claude-opus-latest": undefined,
    "fal_ai/fal-ai/flux-2/turbo": undefined,
    [NATIVE_DEFAULT_MODEL]: undefined,
  }
  for (const [id, brand] of Object.entries(brands)) assert.equal(modelBrand(id), brand, id)
})
