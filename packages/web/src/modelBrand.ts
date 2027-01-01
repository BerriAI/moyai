import { NATIVE_DEFAULT_MODEL } from "@moyai/shared"

export type ModelBrand = "claude" | "openai" | "aws" | "azure" | "gemini" | "meta" | "mistral" | "deepseek"
  | "replicate" | "perplexity" | "huggingface" | "ollama" | "openrouter" | "nvidia"

// Gateway provider prefixes, as in "bedrock/anthropic.claude-…".
const providers: Record<string, ModelBrand> = {
  anthropic: "claude", openai: "openai", chatgpt: "openai", azure: "azure", azure_ai: "azure",
  bedrock: "aws", bedrock_converse: "aws", sagemaker: "aws", sagemaker_chat: "aws",
  gemini: "gemini", google: "gemini", vertex_ai: "gemini", vertex_ai_beta: "gemini",
  meta_llama: "meta", mistral: "mistral", deepseek: "deepseek", replicate: "replicate", perplexity: "perplexity",
  huggingface: "huggingface", ollama: "ollama", ollama_chat: "ollama", openrouter: "openrouter", nvidia_nim: "nvidia",
}

// Model families, for IDs whose prefix names no provider we know ("claude-auto", "team/gpt-6").
// Each name must start a word, so "GPTQ" is not GPT and "ollama" is not Llama.
const word = (names: string) => new RegExp(`(?:^|[^a-z0-9])(?:${names})`)
const families: [RegExp, ModelBrand][] = [
  [word("claude|anthropic"), "claude"], [word("gpt(?![a-z])|chatgpt|openai|codex"), "openai"],
  [word("gemini|gemma"), "gemini"], [word("(?:code)?llama"), "meta"],
  [word("mistral|mixtral|codestral"), "mistral"], [word("deepseek"), "deepseek"],
]

/** Whose logo a model shows: its gateway provider, else the family its name gives away. */
export function modelBrand(id: string): ModelBrand | undefined {
  if (id === NATIVE_DEFAULT_MODEL) return undefined
  const slash = id.indexOf("/")
  const provider = slash < 0 ? undefined : providers[id.slice(0, slash).toLowerCase()]
  return provider ?? families.find(([family]) => family.test(id.toLowerCase()))?.[1]
}
