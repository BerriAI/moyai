import assert from "node:assert/strict"
import test from "node:test"
import { NATIVE_DEFAULT_MODEL } from "@moyai/shared"
import { modelBrand } from "../src/modelBrand.js"

test("a model shows its gateway provider's logo, else its family's", () => {
  const brands = {
    "anthropic/claude-opus-latest": "claude",
    "openai/gpt-6-sol": "openai",
    "chatgpt/gpt-6-astra": "openai",
    // The provider serving the model wins over the family in its name.
    "bedrock/anthropic.claude-3-7-sonnet-20250219-v1:0": "aws",
    "openai/Qwen/Qwen3-ASR-1.7B": "openai",
    "Vertex_AI/gemini-3-pro": "gemini",
    "replicate/meta/codellama-13b": "replicate",
    // No prefix, or one that names no provider: go by the family.
    "claude-auto": "claude",
    "openai-auto": "openai",
    "gemini-4-neon": "gemini",
    "team/deepseek-v4-pro": "deepseek",
    "gpt4o-team": "openai",
    // A family name has to start a word: GPTQ is a quantization, and ollama is not Llama.
    "TheBloke/Llama-2-7B-GPTQ": "meta",
    "TheBloke/Mistral-7B-GPTQ": "mistral",
    "local/phi-4-GPTQ": undefined,
    "my-ollama/phi-4": undefined,
    "codellama-13b": "meta",
    "fal_ai/fal-ai/flux-2/turbo": undefined,
    "test-model": undefined,
    [NATIVE_DEFAULT_MODEL]: undefined,
  }
  for (const [id, brand] of Object.entries(brands)) assert.equal(modelBrand(id), brand, id)
})
