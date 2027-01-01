import "./gateway-models.css"

// Logos are the ones the LiteLLM dashboard ships, so a provider looks the same in both places.
const files = import.meta.glob<string>("../assets/providers/*.svg", { eager: true, query: "?url", import: "default" })
const logo = (name: string) => files[`../assets/providers/${name}.svg`]
const families: Array<[RegExp, string]> = [
  [/^(openai|text-completion-openai|chatgpt|custom_openai|openai_like)$/, "openai_small"],
  [/^anthropic/, "anthropic"],
  [/^azure/, "microsoft_azure"],
  [/^(bedrock|sagemaker)/, "bedrock"],
  [/^(vertex_ai|gemini)/, "google"],
  [/^groq$/, "groq"],
  [/^(mistral|codestral|text-completion-codestral)$/, "mistral"],
  [/^xai$/, "xai"],
  [/^deepseek$/, "deepseek"],
  [/^openrouter$/, "openrouter"],
  [/^together_ai$/, "togetherai"],
  [/^fireworks_ai$/, "fireworks"],
  [/^ollama/, "ollama"],
  [/^cohere/, "cohere"],
  [/^perplexity/, "perplexity-ai"],
  [/^cerebras$/, "cerebras"],
  [/^databricks$/, "databricks"],
  [/^nvidia_nim$/, "nvidia_nim"],
  [/^huggingface$/, "huggingface"],
  [/^cloudflare$/, "cloudflare"],
  [/^snowflake$/, "snowflake"],
  [/^watsonx/, "watsonx"],
  [/^replicate$/, "replicate"],
  [/^litellm_proxy$/, "litellm_monogram"],
]

export function providerLogoUrl(type: string) {
  const match = families.find(([pattern]) => pattern.test(type))
  return match && logo(match[1])
}

/** A provider's logo on a light tile, or its initial when the logo isn't bundled. */
export function ProviderLogo({ type, label, size = 28 }: { type: string; label: string; size?: number }) {
  const url = providerLogoUrl(type)
  return <span className="provider-logo" style={{ width: size, height: size }} aria-hidden="true">
    {url ? <img src={url} alt="" /> : (label.trim()[0] ?? "?").toUpperCase()}
  </span>
}
