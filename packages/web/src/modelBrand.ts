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
const families: [RegExp, ModelBrand][] = [
  [/claude|anthropic/, "claude"], [/gpt|openai|codex/, "openai"], [/gemini|gemma/, "gemini"], [/llama/, "meta"],
  [/mistral|mixtral|codestral/, "mistral"], [/deepseek/, "deepseek"],
]

/** Whose logo a model shows: its gateway provider, else the family its name gives away. */
export function modelBrand(id: string): ModelBrand | undefined {
  if (id === NATIVE_DEFAULT_MODEL) return undefined
  const slash = id.indexOf("/")
  const provider = slash < 0 ? undefined : providers[id.slice(0, slash).toLowerCase()]
  return provider ?? families.find(([family]) => family.test(id.toLowerCase()))?.[1]
}
