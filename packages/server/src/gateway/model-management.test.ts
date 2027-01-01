import assert from "node:assert/strict"
import { it } from "node:test"
import { gatewayModelInput, gatewayProviderInput } from "@moyai/shared"
import {
  catalogModels, createModel, createProvider, createProviderRequest, deleteModelRequest, deleteProviderRequest,
  listGatewayModels, listModelCatalog, ModelManagementError, modelTarget,
} from "./model-management.js"

const signal = new AbortController().signal
const wildcard = { model_name: "anthropic/*", litellm_params: { model: "anthropic/*", api_key: "os.environ/KEY" }, model_info: { id: "m1", db_model: false } }
const models = [
  { model_name: "zeta", litellm_params: { model: "openai/gpt-4o", api_key: "sk-secret", litellm_credential_name: "work-openai" }, model_info: { id: "m2", db_model: true } },
  wildcard,
  // Some gateway routes list a wildcard once per model it matches.
  { ...wildcard, model_name: "anthropic/claude-x" },
  { model_name: "bare", litellm_params: { model: "local-model" }, model_info: { id: "m3", db_model: true } },
  { model_name: "no-id", litellm_params: { model: "openai/x" }, model_info: {} },
]
const credentials = { credentials: [
  { credential_name: "work-openai", credential_info: { custom_llm_provider: "openai" }, credential_values: { api_key: "sk-s****", api_base: "https://api.example.com/v1" } },
  { credential_name: "connector-token", credential_info: {}, credential_values: { token: "secret" } },
] }
const fields = [
  { litellm_provider: "openai", provider_display_name: "OpenAI", credential_fields: [] },
  { litellm_provider: "openai", provider_display_name: "OpenAI-Compatible Endpoints" },
  { litellm_provider: "anthropic", provider_display_name: "Anthropic" },
]
const costs = {
  sample_spec: { litellm_provider: "one of", mode: "one of" },
  "gpt-4o": { litellm_provider: "openai", mode: "chat" },
  "openai/gpt-5": { litellm_provider: "openai", mode: "responses" },
  "text-embedding-3-small": { litellm_provider: "openai", mode: "embedding" },
  "claude-sonnet-5": { litellm_provider: "anthropic", mode: "chat" },
  "anthropic.claude-v9": { litellm_provider: "bedrock_converse", mode: "chat" },
  "vertex_ai/gemini-9": { litellm_provider: "vertex_ai-language-models", mode: "chat" },
}

function gateway(overrides: Record<string, () => Response> = {}) {
  const calls: { path: string; method: string; body?: unknown }[] = []
  const send = async (path: string, init: RequestInit) => {
    const method = init.method ?? "GET"
    calls.push({ path, method, ...(typeof init.body === "string" && { body: JSON.parse(init.body) }) })
    const override = overrides[method + " " + path]
    if (override) return override()
    if (path.startsWith("/v2/model/info")) return Response.json({ data: models, total_pages: 1 })
    if (path === "/credentials" && method === "GET") return Response.json(credentials)
    if (path === "/public/providers/fields") return Response.json(fields)
    if (path === "/public/litellm_model_cost_map") return Response.json(costs)
    return Response.json({ success: true })
  }
  return { send, calls }
}
const detail = (status: number, pattern?: RegExp) => (error: unknown) => error instanceof ModelManagementError &&
  error.statusCode === status && (pattern ? pattern.test(error.detail ?? "") : error.detail === undefined)

it("lists providers already on the gateway with their models and no stored secret", async () => {
  const view = await listGatewayModels(gateway().send, signal)
  assert.deepEqual(view.models, [
    { id: "m1", name: "anthropic/*", target: "anthropic/*", type: "anthropic", editable: false },
    { id: "m3", name: "bare", target: "local-model", type: "", editable: true },
    { id: "m2", name: "zeta", target: "openai/gpt-4o", type: "openai", credential: "work-openai", editable: true },
  ])
  assert.deepEqual(view.providers, [
    // Anthropic has no saved key, but its config model makes it a provider models can be added to.
    { type: "anthropic", label: "Anthropic", credentials: [], canAddModels: true },
    { type: "openai", label: "OpenAI", credentials: [{ name: "work-openai", apiBase: "https://api.example.com/v1" }], canAddModels: true },
  ])
  assert.deepEqual(view.providerTypes, [{ id: "anthropic", label: "Anthropic" }, { id: "openai", label: "OpenAI" }])
  assert.doesNotMatch(JSON.stringify(view), /secret|sk-|os\.environ/)

  const old = await listGatewayModels(gateway({ "GET /public/providers/fields": () => new Response(null, { status: 404 }) }).send, signal)
  assert.ok(old.providerTypes.some(entry => entry.id === "bedrock"), "falls back to the built-in provider list")
})

it("offers the gateway's chat models for one provider", async () => {
  assert.deepEqual((await listModelCatalog(gateway().send, "openai", signal)).models, ["gpt-4o", "gpt-5"])
  assert.deepEqual(catalogModels(costs, "anthropic"), ["claude-sonnet-5"])
  assert.deepEqual(catalogModels(costs, "bedrock"), ["anthropic.claude-v9"])
  assert.deepEqual(catalogModels(costs, "vertex_ai"), ["gemini-9"])
  assert.deepEqual(catalogModels(costs, "groq"), [])
})

it("saves a provider key as a gateway credential and adds models that point at it", async () => {
  const provider = gatewayProviderInput.parse({ name: "work-openai", provider: "openai", apiKey: " sk-live " })
  assert.deepEqual(JSON.parse(String(createProviderRequest(provider).body)), {
    credential_name: "work-openai", credential_info: { custom_llm_provider: "openai" }, credential_values: { api_key: "sk-live" },
  })
  assert.equal(deleteProviderRequest("work-openai").path, "/credentials/work-openai")
  assert.deepEqual(JSON.parse(String(deleteModelRequest("m2").body)), { id: "m2" })
  assert.equal(modelTarget("openai", "gpt-4o"), "openai/gpt-4o")
  assert.equal(modelTarget("openai", "openai/gpt-4o"), "openai/gpt-4o")

  const { send, calls } = gateway()
  await createModel(send, gatewayModelInput.parse({ name: "fast", provider: "openai", model: "gpt-4o-mini" }), signal)
  assert.deepEqual(calls.at(-1), { path: "/model/new", method: "POST", body: {
    model_name: "fast", litellm_params: { model: "openai/gpt-4o-mini", litellm_credential_name: "work-openai" }, model_info: {},
  } })
  assert.ok(!calls.some(call => call.path === "/credentials" && call.method === "POST"))
})

it("reuses the key of a provider that is only in the gateway config, without reading it", async () => {
  const { send, calls } = gateway()
  await createModel(send, gatewayModelInput.parse({ name: "anthropic/claude-sonnet-5", provider: "anthropic", model: "claude-sonnet-5" }), signal)
  assert.deepEqual(calls.slice(-2), [
    { path: "/credentials", method: "POST", body: { credential_name: "anthropic", credential_info: { custom_llm_provider: "anthropic" }, model_id: "m1" } },
    { path: "/model/new", method: "POST", body: {
      model_name: "anthropic/claude-sonnet-5", litellm_params: { model: "anthropic/claude-sonnet-5", litellm_credential_name: "anthropic" }, model_info: {},
    } },
  ])

  const refused = gateway({ "POST /credentials": () => Response.json({ detail: "Credential values are required." }, { status: 400 }) })
  await assert.rejects(createModel(refused.send, { name: "x", provider: "anthropic", model: "x" }, signal), detail(400, /Add the provider with its API key/))
  assert.ok(!refused.calls.some(call => call.path === "/model/new"))
})

it("rejects unsafe input before it reaches the gateway", async () => {
  for (const input of [
    { name: "has space", provider: "openai", apiKey: "k" },
    { name: "ok", provider: "OpenAI!", apiKey: "k" },
    { name: "ok", provider: "openai", apiKey: "" },
    { name: "ok", provider: "openai", apiKey: "k", apiBase: "https://user:pass@example.com" },
    { name: "ok", provider: "openai", apiKey: "k", apiBase: "file:///etc/passwd" },
    { name: "ok", provider: "openai", apiKey: "k", extra: true },
  ]) assert.equal(gatewayProviderInput.safeParse(input).success, false, JSON.stringify(input))
  assert.equal(gatewayModelInput.safeParse({ name: "a\nb", provider: "openai", model: "m" }).success, false)
  assert.equal(gatewayModelInput.safeParse({ name: "openai/*", provider: "openai", model: "*" }).success, true)

  const { send, calls } = gateway()
  await assert.rejects(createModel(send, { name: "x", provider: "groq", model: "m" }, signal), detail(400, /Add this provider first/))
  await assert.rejects(createModel(send, { name: "x", provider: "openai", credential: "gone", model: "m" }, signal), detail(400, /no longer saved/))
  assert.ok(!calls.some(call => call.path === "/model/new"))
})

it("explains duplicates and hides raw gateway errors", async () => {
  const duplicate = gateway({ "POST /credentials": () => Response.json(
    { error: { message: "Credential 'a' already exists. Update it with PATCH /credentials/a, or delete it first.", type: "None", code: "409" } }, { status: 409 }) })
  await assert.rejects(createProvider(duplicate.send, { name: "a", provider: "openai", apiKey: "k" }, signal), detail(409, /already exists\. Pick another name/))

  const crash = gateway({ "GET /credentials": () => Response.json({ error: { message: "Traceback: sk-abcdefghijklmnopqrstuvwxyz123456" } }, { status: 500 }) })
  await assert.rejects(listGatewayModels(crash.send, signal), detail(502))

  const denied = gateway({ "GET /credentials": () => Response.json({ error: { message: "Only proxy admin can do this" } }, { status: 403 }) })
  await assert.rejects(listGatewayModels(denied.send, signal), detail(403))
})
