import { z } from "zod"
import {
  safeManagementErrorDetail, type GatewayModelInput, type GatewayModelsView, type GatewayModelView,
  type GatewayProviderInput, type GatewayProviderView,
} from "@moyai/shared"
import { readGatewayErrorText, sanitizeGatewayError } from "./errors.js"
import { jsonRequest, type ManagementRequest } from "./management-request.js"

type Send = (path: string, init: RequestInit) => Promise<Response>

// The gateway masks stored keys, but only the fields named here ever leave the
// server, so a new secret field on the gateway cannot reach the browser.
const modelRows = z.object({
  data: z.array(z.object({
    model_name: z.string(),
    litellm_params: z.object({
      model: z.string().nullish(), litellm_credential_name: z.string().nullish(),
    }).nullish(),
    model_info: z.object({ id: z.string().nullish(), db_model: z.boolean().nullish() }).nullish(),
  })),
})
const credentialRows = z.object({
  credentials: z.array(z.object({
    credential_name: z.string(),
    credential_info: z.object({ custom_llm_provider: z.string().nullish() }).nullish(),
    credential_values: z.object({ api_base: z.string().nullish() }).nullish(),
  })),
})

export function modelViews(body: unknown): GatewayModelView[] {
  return modelRows.parse(body).data.flatMap(row => {
    const id = row.model_info?.id
    if (!id) return []
    const provider = row.litellm_params?.litellm_credential_name
    return [{
      id, name: row.model_name, target: row.litellm_params?.model ?? "",
      ...(provider && { provider }), editable: row.model_info?.db_model === true,
    }]
  }).sort((a, b) => a.name.localeCompare(b.name))
}

export function providerViews(body: unknown): GatewayProviderView[] {
  return credentialRows.parse(body).credentials.flatMap(row => {
    const provider = row.credential_info?.custom_llm_provider
    // Credentials without a provider belong to other gateway features, such as connectors.
    if (!provider) return []
    const apiBase = row.credential_values?.api_base
    return [{ name: row.credential_name, provider, ...(apiBase && { apiBase }) }]
  }).sort((a, b) => a.name.localeCompare(b.name))
}

export function createProviderRequest(input: GatewayProviderInput): ManagementRequest {
  return jsonRequest("/credentials", "POST", {
    credential_name: input.name,
    credential_info: { custom_llm_provider: input.provider },
    credential_values: { api_key: input.apiKey, ...(input.apiBase && { api_base: input.apiBase }) },
  })
}

export function deleteProviderRequest(name: string): ManagementRequest {
  return { path: "/credentials/" + encodeURIComponent(name), method: "DELETE" }
}

/** The model id the gateway calls: the provider's id with its provider prefix, added once. */
export function modelTarget(provider: string, model: string) {
  return model.startsWith(provider + "/") ? model : provider + "/" + model
}

export function createModelRequest(input: GatewayModelInput, provider: GatewayProviderView): ManagementRequest {
  return jsonRequest("/model/new", "POST", {
    model_name: input.name,
    litellm_params: { model: modelTarget(provider.provider, input.model), litellm_credential_name: provider.name },
    model_info: {},
  })
}

export function deleteModelRequest(id: string): ManagementRequest {
  return jsonRequest("/model/delete", "POST", { id })
}

export class ModelManagementError extends Error {
  constructor(readonly statusCode: number, message: string, readonly detail?: string) { super(message) }
}

async function call(send: Send, { path, method, body }: ManagementRequest, signal: AbortSignal) {
  const response = await send(path, {
    method, body, signal, headers: typeof body === "string" ? { "content-type": "application/json" } : undefined,
  })
  if (response.ok) return response
  const reason = sanitizeGatewayError(await readGatewayErrorText(response.body)).message
  const status = response.status >= 400 && response.status < 500 ? response.status : 502
  throw new ModelManagementError(status, "Gateway rejected the action.",
    status === 400 || status === 409 || status === 422 ? safeManagementErrorDetail(reason) : undefined)
}

export async function listProviders(send: Send, signal: AbortSignal) {
  return providerViews(await (await call(send, { path: "/credentials", method: "GET" }, signal)).json())
}

export async function listGatewayModels(send: Send, signal: AbortSignal): Promise<GatewayModelsView> {
  const [models, providers] = await Promise.all([
    call(send, { path: "/model/info", method: "GET" }, signal).then(async response => modelViews(await response.json())),
    listProviders(send, signal),
  ])
  return { models, providers }
}

export async function createProvider(send: Send, input: GatewayProviderInput, signal: AbortSignal) {
  try {
    await (await call(send, createProviderRequest(input), signal)).body?.cancel()
  } catch (error) {
    // The gateway's own text suggests a raw API call. Say what to do in Moyai instead.
    if (error instanceof ModelManagementError && error.statusCode === 409) {
      throw new ModelManagementError(409, error.message, "A provider with this name already exists. Pick another name, or delete the existing one first.")
    }
    throw error
  }
}

export async function deleteProvider(send: Send, name: string, signal: AbortSignal) {
  await (await call(send, deleteProviderRequest(name), signal)).body?.cancel()
}

export async function createModel(send: Send, input: GatewayModelInput, signal: AbortSignal) {
  const provider = (await listProviders(send, signal)).find(entry => entry.name === input.provider)
  if (!provider) throw new ModelManagementError(400, "Unknown provider.", "Add this provider first, then add its models.")
  await (await call(send, createModelRequest(input, provider), signal)).body?.cancel()
}

export async function deleteModel(send: Send, id: string, signal: AbortSignal) {
  await (await call(send, deleteModelRequest(id), signal)).body?.cancel()
}
