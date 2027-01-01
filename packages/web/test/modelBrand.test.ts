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
    // OpenAI's reasoning models have no "gpt" in the name.
    "o3-pro": "openai",
    "team/o4-mini": "openai",
    "gpt-4o": "openai",
    "gpt-3.5-turbo": "openai",
    "gpt-sol-latest": "openai",
    "gpt-oss-120b": "openai",
    "team/gpt-realtime": "openai",
    // An o-series name only counts at the start of the model name.
    "AIDC-AI/marco-o1": undefined,
    "Mini-o3-7B-v1": undefined,
    "llama-o1-supernova": "meta",
    // Other makers' models that only start with "gpt".
    "nomic/gpt4all-j": undefined,
    "EleutherAI/gpt-neo-2.7B": undefined,
    "EleutherAI/gpt-j-6b": undefined,
    // A fine-tune shows its base model's maker.
    "ft:gpt-6:acme::abc123": "openai",
    "team/ft:gpt-4o-mini:acme:llama-tuned:abc": "openai",
    // Only the name counts, not a family word in an unknown prefix.
    "openai-team/claude-opus-latest": "claude",
    "claude-proxy/mistral-large": "mistral",
    "fal_ai/fal-ai/flux-2/turbo": undefined,
    "test-model": undefined,
    [NATIVE_DEFAULT_MODEL]: undefined,
  }
  for (const [id, brand] of Object.entries(brands)) assert.equal(modelBrand(id), brand, id)
})
