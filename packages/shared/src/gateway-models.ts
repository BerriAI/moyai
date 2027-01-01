import { z } from "zod"

// Names the gateway stores and shows back. No control characters, so a value
// can never smuggle a header or a second line into a gateway request.
const label = z.string().trim().min(1).max(200).regex(/^[^\p{C}]+$/u)
/** LiteLLM provider ids such as `openai`, `azure_ai` or `vertex_ai-language-models`. */
const providerType = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
/** A credential field name the gateway defines for a provider, such as `api_key` or `aws_region_name`. */
const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)

/**
 * A provider key to save. `values` holds the fields the gateway asks for that provider.
 * They are write-only: sent to the gateway and never read back.
 */
export const gatewayProviderInput = z.object({
  name: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  provider: providerType,
  values: z.record(fieldKey, z.string().trim().min(1).max(16384))
    .refine(values => Object.keys(values).length >= 1 && Object.keys(values).length <= 24, "Enter the provider’s credentials."),
}).strict()
export type GatewayProviderInput = z.infer<typeof gatewayProviderInput>

/**
 * A model to add under a provider. `provider` is the LiteLLM provider id. `credential` picks
 * one of its saved keys; without it the gateway's existing key for that provider is used.
 */
export const gatewayModelInput = z.object({
  name: label,
  provider: providerType,
  credential: gatewayProviderInput.shape.name.optional(),
  model: label,
}).strict()
export type GatewayModelInput = z.infer<typeof gatewayModelInput>

/** One credential field the gateway needs for a provider. */
export interface GatewayProviderField {
  key: string
  label: string
  required: boolean
  /** Secret fields are typed into a password input and never shown again. */
  secret: boolean
  placeholder?: string
  /** Allowed values, when the gateway limits the field to a fixed list. */
  options?: string[]
}

export interface GatewayProviderType {
  id: string
  label: string
  fields: GatewayProviderField[]
}

/** What most providers need. Used when the gateway does not say which fields a provider takes. */
export const DEFAULT_GATEWAY_PROVIDER_FIELDS: readonly GatewayProviderField[] = [
  { key: "api_key", label: "API key", required: true, secret: true },
  { key: "api_base", label: "API base", required: false, secret: false, placeholder: "https://api.example.com/v1" },
]

/** One provider on the gateway, with the keys saved for it. */
export interface GatewayProviderView {
  type: string
  label: string
  /** Keys saved as gateway credentials. Empty when the provider only comes from existing models. */
  credentials: Array<{ name: string; apiBase?: string }>
  /** True when models can be added: a key is saved, or an existing model's key can be reused. */
  canAddModels: boolean
}

export interface GatewayModelView {
  id: string
  name: string
  /** The model the gateway calls, for example `openai/gpt-4o`. */
  target: string
  /** LiteLLM provider id, empty when the gateway does not say. */
  type: string
  /** The saved key this model uses, when it uses one. */
  credential?: string
  /** False for models defined in the gateway's config file, which only that file can change. */
  editable: boolean
}

export interface GatewayModelsView {
  models: GatewayModelView[]
  providers: GatewayProviderView[]
  /** Every provider the gateway supports, for the add-provider picker. */
  providerTypes: GatewayProviderType[]
}

export interface GatewayModelCatalogView {
  /** Model ids the gateway knows for a provider, without the provider prefix. */
  models: string[]
}

/** The model id the gateway calls: the provider's id with its provider prefix, added once. */
export function gatewayModelTarget(provider: string, model: string) {
  return model.startsWith(provider + "/") ? model : provider + "/" + model
}

/**
 * The name a new model gets. The gateway treats two models with one name as one model and
 * splits requests between them, so a name that is already taken gets the provider's prefix.
 * Returns undefined when that is taken too, and the admin has to remove or rename one first.
 */
export function gatewayModelName(provider: string, model: string, taken: ReadonlySet<string>): string | undefined {
  const prefixed = gatewayModelTarget(provider, model)
  if (model !== "*" && !taken.has(model)) return model
  return taken.has(prefixed) ? undefined : prefixed
}

/** Used when the gateway does not publish its provider list. Any LiteLLM provider id can be typed. */
export const GATEWAY_PROVIDER_TYPES: ReadonlyArray<GatewayProviderType> = ([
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
] as Array<{ id: string; label: string }>).map(entry => ({ ...entry, fields: [...DEFAULT_GATEWAY_PROVIDER_FIELDS] }))
