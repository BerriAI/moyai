import type { AccountLogin } from "../auth/account-login.js"

// Let scripts see embeddings, image and audio models too. Return only discovery
// fields, never deployment parameters or price-map aliases from the gateway.
export async function scriptModels(
  login: AccountLogin, userId: string, revision: string, headers: Headers, signal: AbortSignal,
) {
  const response = await login.exchange(userId, "/v1/models", {
    headers, signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
  }, revision)
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(new Error("Cannot load the current user's models."), { statusCode: response.status })
  }
  type Model = { id: string; owned_by?: string; mode?: string; blocked?: boolean }
  const result = await response.json().catch(() => null) as { data?: Model[] } | null
  const data = result?.data
  if (!Array.isArray(data)) throw Object.assign(new Error("Invalid model list."), { statusCode: 502 })
  return data.filter(model => typeof model?.id === "string" && model.id && !model.blocked && model.id !== "default"
    && !model.id.includes("*") && !/(?:^|\/)\d+-x-\d+\//.test(model.id))
    .map(({ id, owned_by, mode }) => ({ id, object: "model", owned_by, mode }))
}

// Model inputs pass through, but the script cannot supply alternative gateway
// credentials, destinations, deployment settings or routing fallbacks.
const reserved = new Set([
  "api_base", "api_key", "base_url", "api_version", "azure_endpoint", "aws_access_key_id", "aws_secret_access_key",
  "vertex_credentials", "credentials", "client", "custom_llm_provider", "deployment_id", "model_list",
  "fallbacks", "context_window_fallbacks", "content_policy_fallbacks", "extra_body", "extra_headers", "headers",
  "litellm_params", "litellm_metadata", "proxy_server_request", "router_settings", "user_api_key_dict",
  "mock_response", "metadata", "deployment", "specific_deployment", "user_config", "request_timeout",
])

export const reservedParameter = (name: string) => reserved.has(name.toLowerCase())

export interface ScriptInput {
  model?: string
  input?: FormData | Buffer | Record<string, unknown>
}

/** Returns undefined for a body that must not be forwarded. */
export async function scriptInput(body: unknown, contentType = ""): Promise<ScriptInput | undefined> {
  if (body === undefined || body === null || (Buffer.isBuffer(body) && !body.length)) return {}
  let input: FormData | Record<string, unknown>
  if (Buffer.isBuffer(body)) {
    if (!/^(?:multipart\/form-data|application\/x-www-form-urlencoded)\s*(?:;|$)/i.test(contentType)) {
      // LiteLLM reads JSON whatever its content type. Only application/json is checked below.
      try {
        JSON.parse(body.toString())
        return
      } catch {
        return { input: body }
      }
    }
    // Re-encode parsed fields so the upstream sees exactly the model checked
    // below. Keep repeated image fields and their ordering intact.
    const form = await new Response(new Uint8Array(body), { headers: { "content-type": contentType } })
      .formData().catch(() => undefined)
    // Tools must be JSON, where the relay checks inline MCP servers.
    if (!form || form.getAll("model").length > 1 || form.has("tools") || form.has("mcp_servers")) return
    input = form
  } else {
    if (typeof body !== "object" || Array.isArray(body)) return
    input = body as Record<string, unknown>
  }
  const fields = input instanceof FormData ? input.keys() : Object.keys(input)
  for (const name of fields) if (reservedParameter(name)) return
  const model = (input instanceof FormData ? input.get("model") : input.model) ?? undefined
  if (model === undefined) return { input }
  if (typeof model !== "string" || !model.trim() || /[\p{Cc}]/u.test(model)) return
  return { model, input }
}
