import { z } from "zod"

// Names the gateway stores and shows back. No control characters, so a value
// can never smuggle a header or a second line into a gateway request.
const label = z.string().trim().min(1).max(200).regex(/^[^\p{C}]+$/u)
/** LiteLLM provider ids such as `openai`, `azure_ai` or `vertex_ai-language-models`. */
const providerType = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const apiBase = z.string().trim().url().max(2048).refine(value => {
  try {
    const url = new URL(value)
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
  } catch { return false }
}, "Use an http or https URL without credentials.")

/** A saved provider credential. The key is write-only: it is sent to the gateway and never read back. */
export const gatewayProviderInput = z.object({
  name: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  provider: providerType,
  apiKey: z.string().trim().min(1).max(8192),
  apiBase: apiBase.optional(),
}).strict()
export type GatewayProviderInput = z.infer<typeof gatewayProviderInput>

/** A model served through a saved provider. `name` is what people pick; `model` is the provider's own id. */
export const gatewayModelInput = z.object({
  name: label,
  provider: gatewayProviderInput.shape.name,
  model: label,
}).strict()
export type GatewayModelInput = z.infer<typeof gatewayModelInput>

export interface GatewayProviderView {
  name: string
  provider: string
  apiBase?: string
}

export interface GatewayModelView {
  id: string
  name: string
  /** The model the gateway calls, for example `openai/gpt-4o`. */
  target: string
  /** The saved provider this model uses, when it uses one. */
  provider?: string
  /** False for models defined in the gateway's config file, which only that file can change. */
  editable: boolean
}

export interface GatewayModelsView {
  models: GatewayModelView[]
  providers: GatewayProviderView[]
}

/** Common providers offered as suggestions. Any LiteLLM provider id can be typed. */
export const GATEWAY_PROVIDER_TYPES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "azure", label: "Azure OpenAI" },
  { id: "azure_ai", label: "Azure AI Foundry" },
  { id: "bedrock", label: "Amazon Bedrock" },
  { id: "vertex_ai", label: "Google Vertex AI" },
  { id: "gemini", label: "Google AI Studio" },
  { id: "groq", label: "Groq" },
  { id: "mistral", label: "Mistral" },
  { id: "xai", label: "xAI" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "together_ai", label: "Together AI" },
  { id: "fireworks_ai", label: "Fireworks AI" },
  { id: "ollama", label: "Ollama" },
  { id: "hosted_vllm", label: "vLLM" },
]
