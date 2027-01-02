import { NATIVE_DEFAULT_MODEL } from "@moyai/shared"

export type ModelBrand = "claude" | "openai" | "aws" | "azure" | "gemini" | "googlecloud" | "meta" | "mistral" | "deepseek"
  | "replicate" | "perplexity" | "huggingface" | "ollama" | "openrouter" | "nvidia"

// Gateway provider prefixes, as in "bedrock/anthropic.claude-…". The logo is the provider serving the
// model, not the model's maker: Bedrock and Vertex serve other makers' models too.
const providers: Record<string, ModelBrand> = {
  anthropic: "claude", openai: "openai", chatgpt: "openai", azure: "azure", azure_ai: "azure",
  bedrock: "aws", bedrock_converse: "aws", sagemaker: "aws", sagemaker_chat: "aws",
  gemini: "gemini", vertex_ai: "googlecloud", vertex_ai_beta: "googlecloud",
  meta_llama: "meta", mistral: "mistral", deepseek: "deepseek", replicate: "replicate", perplexity: "perplexity",
  huggingface: "huggingface", ollama: "ollama", ollama_chat: "ollama", openrouter: "openrouter", nvidia_nim: "nvidia",
}

/** Whose logo a model shows: the gateway provider its ID is prefixed with, if we know it. */
export function modelBrand(id: string): ModelBrand | undefined {
  if (id === NATIVE_DEFAULT_MODEL) return undefined
  const slash = id.indexOf("/")
  return slash < 0 ? undefined : providers[id.slice(0, slash).toLowerCase()]
}
