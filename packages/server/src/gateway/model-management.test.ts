import assert from "node:assert/strict"
import { it } from "node:test"
import { gatewayModelInput, gatewayProviderInput } from "@moyai/shared"
import {
  createModel, createProvider, createProviderRequest, deleteModelRequest, deleteProviderRequest,
  listGatewayModels, ModelManagementError, modelTarget,
} from "./model-management.js"

const signal = new AbortController().signal
const models = { data: [
  { model_name: "zeta", litellm_params: { model: "openai/gpt-4o", api_key: "sk-secret", litellm_credential_name: "work-openai" }, model_info: { id: "m2", db_model: true } },
  { model_name: "alpha", litellm_params: { model: "anthropic/*", api_key: "os.environ/KEY" }, model_info: { id: "m1", db_model: false } },
  { model_name: "no-id", litellm_params: { model: "openai/x" }, model_info: {} },
] }
const credentials = { credentials: [
  { credential_name: "work-openai", credential_info: { custom_llm_provider: "openai" }, credential_values: { api_key: "sk-s****", api_base: "https://api.example.com/v1" } },
  { credential_name: "connector-token", credential_info: {}, credential_values: { token: "secret" } },
] }

function gateway(overrides: Record<string, () => Response> = {}) {
  const calls: { path: string; method: string; body?: unknown }[] = []
  const send = async (path: string, init: RequestInit) => {
    const method = init.method ?? "GET"
    calls.push({ path, method, ...(typeof init.body === "string" && { body: JSON.parse(init.body) }) })
    const override = overrides[method + " " + path]
    if (override) return override()
    if (path === "/model/info") return Response.json(models)
    if (path === "/credentials" && method === "GET") return Response.json(credentials)
    return Response.json({ success: true })
  }
  return { send, calls }
}

it("lists models and providers without any stored secret", async () => {
  const view = await listGatewayModels(gateway().send, signal)
  assert.deepEqual(view, {
    models: [
      { id: "m1", name: "alpha", target: "anthropic/*", editable: false },
      { id: "m2", name: "zeta", target: "openai/gpt-4o", provider: "work-openai", editable: true },
    ],
    providers: [{ name: "work-openai", provider: "openai", apiBase: "https://api.example.com/v1" }],
  })
  assert.doesNotMatch(JSON.stringify(view), /secret|sk-|os\.environ/)
})

it("saves a provider key as a gateway credential and a model that points at it", async () => {
  const provider = gatewayProviderInput.parse({ name: "work-openai", provider: "openai", apiKey: " sk-live " })
  assert.deepEqual(JSON.parse(String(createProviderRequest(provider).body)), {
    credential_name: "work-openai", credential_info: { custom_llm_provider: "openai" }, credential_values: { api_key: "sk-live" },
  })
  assert.equal(deleteProviderRequest("work-openai").path, "/credentials/work-openai")
  assert.deepEqual(JSON.parse(String(deleteModelRequest("m2").body)), { id: "m2" })
  assert.equal(modelTarget("openai", "gpt-4o"), "openai/gpt-4o")
  assert.equal(modelTarget("openai", "openai/gpt-4o"), "openai/gpt-4o")

  const { send, calls } = gateway()
  await createModel(send, gatewayModelInput.parse({ name: "fast", provider: "work-openai", model: "gpt-4o-mini" }), signal)
  assert.deepEqual(calls.at(-1), { path: "/model/new", method: "POST", body: {
    model_name: "fast", litellm_params: { model: "openai/gpt-4o-mini", litellm_credential_name: "work-openai" }, model_info: {},
  } })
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
  assert.equal(gatewayModelInput.safeParse({ name: "a\nb", provider: "p", model: "m" }).success, false)
  assert.equal(gatewayModelInput.safeParse({ name: "openai/*", provider: "p", model: "*" }).success, true)

  const { send, calls } = gateway()
  await assert.rejects(createModel(send, { name: "x", provider: "missing", model: "m" }, signal),
    (error: unknown) => error instanceof ModelManagementError && error.statusCode === 400 && /Add this provider first/.test(error.detail ?? ""))
  assert.ok(!calls.some(call => call.path === "/model/new"))
})

it("explains duplicates and hides raw gateway errors", async () => {
  const duplicate = gateway({ "POST /credentials": () => Response.json(
    { error: { message: "Credential 'a' already exists. Update it with PATCH /credentials/a, or delete it first.", type: "None", code: "409" } }, { status: 409 }) })
  await assert.rejects(createProvider(duplicate.send, { name: "a", provider: "openai", apiKey: "k" }, signal),
    (error: unknown) => error instanceof ModelManagementError && error.statusCode === 409 && /already exists\. Pick another name/.test(error.detail ?? ""))

  const crash = gateway({ "GET /model/info": () => Response.json({ error: { message: "Traceback: sk-abcdefghijklmnopqrstuvwxyz123456" } }, { status: 500 }) })
  await assert.rejects(listGatewayModels(crash.send, signal),
    (error: unknown) => error instanceof ModelManagementError && error.statusCode === 502 && error.detail === undefined)

  const denied = gateway({ "GET /credentials": () => Response.json({ error: { message: "Only proxy admin can do this" } }, { status: 403 }) })
  await assert.rejects(listGatewayModels(denied.send, signal),
    (error: unknown) => error instanceof ModelManagementError && error.statusCode === 403 && error.detail === undefined)
})
