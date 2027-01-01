import { z } from "zod"
import {
  DEFAULT_GATEWAY_PROVIDER_FIELDS, GATEWAY_PROVIDER_TYPES, gatewayModelTarget, safeManagementErrorDetail, type GatewayModelCatalogView,
  type GatewayModelInput, type GatewayModelsView, type GatewayModelView, type GatewayProviderField,
  type GatewayProviderInput, type GatewayProviderType, type GatewayProviderView,
} from "@moyai/shared"
import { readGatewayErrorText, sanitizeGatewayError } from "./errors.js"
import { jsonRequest, type ManagementRequest } from "./management-request.js"

type Send = (path: string, init: RequestInit) => Promise<Response>

// The gateway masks stored keys, but only the fields named here ever leave the
// server, so a new secret field on the gateway cannot reach the browser.
const modelPage = z.object({
  data: z.array(z.object({
    model_name: z.string(),
    litellm_params: z.object({
      model: z.string().nullish(), litellm_credential_name: z.string().nullish(), custom_llm_provider: z.string().nullish(),
    }).nullish(),
    model_info: z.object({ id: z.string().nullish(), db_model: z.boolean().nullish() }).nullish(),
  })),
  total_pages: z.number().int().nullish(),
})
const credentialRows = z.object({
  credentials: z.array(z.object({
    credential_name: z.string(),
    credential_info: z.object({ custom_llm_provider: z.string().nullish() }).nullish(),
    credential_values: z.object({ api_base: z.string().nullish() }).nullish(),
  })),
})
const providerFields = z.array(z.object({
  litellm_provider: z.string(), provider_display_name: z.string(),
  credential_fields: z.array(z.object({
    key: z.string(), label: z.string().nullish(), required: z.boolean().nullish(), field_type: z.string().nullish(),
    placeholder: z.string().nullish(), options: z.array(z.string()).nullish(),
  })).nullish(),
}))

function fieldViews(fields: NonNullable<z.infer<typeof providerFields>[number]["credential_fields"]>): GatewayProviderField[] {
  const views = fields.flatMap(field => /^[a-z][a-z0-9_]{0,63}$/.test(field.key) ? [{
    key: field.key, label: field.label || field.key, required: field.required === true,
    // Anything that is not plainly a text or choice field is treated as a secret.
    secret: field.field_type !== "text" && field.field_type !== "select",
    ...(field.placeholder && { placeholder: field.placeholder }),
    ...(field.options?.length && { options: field.options }),
  }] : [])
  return views.length ? views : [...DEFAULT_GATEWAY_PROVIDER_FIELDS]
}
const costMap = z.record(z.unknown())
const costEntry = z.object({ litellm_provider: z.string(), mode: z.string().nullish() })

interface Credential { name: string; type: string; apiBase?: string }

/** The provider a model belongs to: what the gateway records, else the prefix of the model it calls. */
function providerOf(target: string, explicit?: string | null) {
  if (explicit) return explicit
  const slash = target.indexOf("/")
  return slash > 0 ? target.slice(0, slash) : ""
}

export function modelViews(rows: z.infer<typeof modelPage>["data"]): GatewayModelView[] {
  const seen = new Set<string>()
  return rows.flatMap(row => {
    const id = row.model_info?.id
    // A wildcard model can be listed once per model it matches. One row per gateway model is enough.
    if (!id || seen.has(id)) return []
    seen.add(id)
    const target = row.litellm_params?.model ?? ""
    const credential = row.litellm_params?.litellm_credential_name
    return [{
      id, name: row.model_name, target, type: providerOf(target, row.litellm_params?.custom_llm_provider),
      ...(credential && { credential }), editable: row.model_info?.db_model === true,
    }]
  }).sort((a, b) => a.name.localeCompare(b.name))
}

export function credentialViews(body: unknown): Credential[] {
  return credentialRows.parse(body).credentials.flatMap(row => {
    const type = row.credential_info?.custom_llm_provider
    // Credentials without a provider belong to other gateway features, such as connectors.
    if (!type) return []
    const apiBase = row.credential_values?.api_base
    return [{ name: row.credential_name, type, ...(apiBase && { apiBase }) }]
  }).sort((a, b) => a.name.localeCompare(b.name))
}

/** Providers already on the gateway: every one with a saved key, and every one an existing model uses. */
export function providerViews(models: GatewayModelView[], credentials: Credential[], types: readonly GatewayProviderType[]): GatewayProviderView[] {
  const label = (type: string) => types.find(entry => entry.id === type)?.label ?? type
  const ids = new Set([...credentials.map(entry => entry.type), ...models.map(model => model.type).filter(Boolean)])
  return [...ids].map(type => {
    const saved = credentials.filter(entry => entry.type === type).map(({ name, apiBase }) => ({ name, ...(apiBase && { apiBase }) }))
    return {
      type, label: label(type), credentials: saved,
      canAddModels: saved.length > 0 || models.some(model => model.type === type),
    }
  }).sort((a, b) => a.label.localeCompare(b.label))
}

/** Model ids from the gateway's catalog that a provider serves, without the provider prefix. */
export function catalogModels(body: unknown, provider: string): string[] {
  const models = new Set<string>()
  for (const [key, value] of Object.entries(costMap.parse(body))) {
    const entry = costEntry.safeParse(value)
    if (!entry.success) continue
    const { litellm_provider: owner, mode } = entry.data
    // Bedrock and Vertex list their models under variants of the provider id.
    const matches = owner === provider || owner.startsWith(provider + "-") || (provider === "bedrock" && owner === "bedrock_converse")
    if (!matches || (mode && mode !== "chat" && mode !== "responses")) continue
    const id = [owner, provider].reduce((name, prefix) => name.startsWith(prefix + "/") ? name.slice(prefix.length + 1) : name, key)
    if (id && !/[\p{C}]/u.test(id) && id.length <= 200) models.add(id)
  }
  return [...models].sort((a, b) => a.localeCompare(b)).slice(0, 2000)
}

export function createProviderRequest(input: GatewayProviderInput): ManagementRequest {
  return jsonRequest("/credentials", "POST", {
    credential_name: input.name,
    credential_info: { custom_llm_provider: input.provider },
    credential_values: input.values,
  })
}

/** Only fields the gateway lists for the provider are forwarded, and every required one must be there. */
export function checkProviderValues(input: GatewayProviderInput, fields: readonly GatewayProviderField[]) {
  const known = new Set(fields.map(field => field.key))
  const unknown = Object.keys(input.values).find(key => !known.has(key))
  if (unknown) throw new ModelManagementError(400, "Unknown field.", "This provider does not take one of the fields sent. Refresh and try again.")
  const missing = fields.find(field => field.required && !input.values[field.key])
  if (missing) throw new ModelManagementError(400, "Missing field.", `Enter the ${missing.label} for this provider.`)
  for (const field of fields) {
    const value = input.values[field.key]
    if (value && field.options && !field.options.includes(value)) {
      throw new ModelManagementError(400, "Invalid field.", `Pick one of the listed values for ${field.label}.`)
    }
  }
}

/** Saves the key an existing model already uses as a credential, so new models can share it. The key never leaves the gateway. */
export function reuseProviderRequest(provider: string, modelId: string): ManagementRequest {
  return jsonRequest("/credentials", "POST", {
    credential_name: provider, credential_info: { custom_llm_provider: provider }, model_id: modelId,
  })
}

export function deleteProviderRequest(name: string): ManagementRequest {
  return { path: "/credentials/" + encodeURIComponent(name), method: "DELETE" }
}

export const modelTarget = gatewayModelTarget

export function createModelRequest(input: GatewayModelInput, credential: string): ManagementRequest {
  return jsonRequest("/model/new", "POST", {
    model_name: input.name,
    litellm_params: { model: modelTarget(input.provider, input.model), litellm_credential_name: credential },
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

const get = async (send: Send, path: string, signal: AbortSignal) => (await call(send, { path, method: "GET" }, signal)).json()

const PAGE_SIZE = 100
const MAX_PAGES = 200

/** Every model on the gateway. `complete` is false when the gateway has more than could be read. */
async function readModels(send: Send, signal: AbortSignal) {
  const rows: z.infer<typeof modelPage>["data"] = []
  let complete = false
  for (let page = 1; page <= MAX_PAGES && !complete; page++) {
    const body = modelPage.parse(await get(send, `/v2/model/info?page=${page}&size=${PAGE_SIZE}`, signal))
    rows.push(...body.data)
    // Without a page count, a short page is the only sign of the end.
    complete = body.total_pages != null ? page >= body.total_pages : body.data.length < PAGE_SIZE
  }
  return { models: modelViews(rows), complete }
}

const listModels = async (send: Send, signal: AbortSignal) => (await readModels(send, signal)).models

/**
 * The providers the gateway supports and the credentials each one takes. Only a gateway that
 * does not have the route falls back to the built-in list. With `strict`, any other failure is
 * raised, so a save is never checked against the wrong fields.
 */
async function listProviderTypes(send: Send, signal: AbortSignal, strict = false): Promise<GatewayProviderType[]> {
  try {
    const seen = new Set<string>()
    const types = providerFields.parse(await get(send, "/public/providers/fields", signal)).flatMap(entry => {
      if (seen.has(entry.litellm_provider)) return []
      seen.add(entry.litellm_provider)
      return [{ id: entry.litellm_provider, label: entry.provider_display_name, fields: fieldViews(entry.credential_fields ?? []) }]
    })
    if (types.length) return types.sort((a, b) => a.label.localeCompare(b.label))
  } catch (error) {
    const missing = error instanceof ModelManagementError && error.statusCode === 404
    if (signal.aborted || (strict && !missing)) throw error
  }
  // Older gateways do not publish the list. The common providers still cover most setups.
  return [...GATEWAY_PROVIDER_TYPES]
}

async function gatewayState(send: Send, signal: AbortSignal) {
  const [models, credentials] = await Promise.all([
    listModels(send, signal),
    get(send, "/credentials", signal).then(credentialViews),
  ])
  return { models, credentials }
}

export async function listGatewayModels(send: Send, signal: AbortSignal): Promise<GatewayModelsView> {
  const [{ models, credentials }, providerTypes] = await Promise.all([gatewayState(send, signal), listProviderTypes(send, signal)])
  return { models, providers: providerViews(models, credentials, providerTypes), providerTypes }
}

export async function listModelCatalog(send: Send, provider: string, signal: AbortSignal): Promise<GatewayModelCatalogView> {
  return { models: catalogModels(await get(send, "/public/litellm_model_cost_map", signal), provider) }
}

const drain = async (response: Response) => { await response.body?.cancel() }

export async function createProvider(send: Send, input: GatewayProviderInput, signal: AbortSignal) {
  const type = (await listProviderTypes(send, signal, true)).find(entry => entry.id === input.provider)
  checkProviderValues(input, type?.fields ?? DEFAULT_GATEWAY_PROVIDER_FIELDS)
  try {
    await drain(await call(send, createProviderRequest(input), signal))
  } catch (error) {
    // The gateway's own text suggests a raw API call. Say what to do in Moyai instead.
    if (error instanceof ModelManagementError && error.statusCode === 409) {
      throw new ModelManagementError(409, error.message, "A key with this name already exists. Pick another name, or remove the existing one first.")
    }
    throw error
  }
}

export async function deleteProvider(send: Send, name: string, signal: AbortSignal) {
  // Models that point at a removed key stay listed and fail on first use, so they have to go first.
  const { models, complete } = await readModels(send, signal)
  const using = models.filter(model => model.credential === name).length
  if (!using && !complete) {
    throw new ModelManagementError(409, "Too many models.", "This gateway has too many models to check from Moyai. Remove the key in the gateway dashboard.")
  }
  if (using) {
    throw new ModelManagementError(409, "Key in use.",
      `${using} ${using === 1 ? "model uses" : "models use"} this key. Remove ${using === 1 ? "it" : "them"} first.`)
  }
  await drain(await call(send, deleteProviderRequest(name), signal))
}

/** The saved key a new model should use, saving the provider's existing key first when it has none saved. */
async function credentialFor(send: Send, input: GatewayModelInput, signal: AbortSignal) {
  const { models, credentials } = await gatewayState(send, signal)
  // The gateway would quietly merge a second model with this name into the first and split requests between them.
  if (models.some(model => model.name === input.name)) {
    throw new ModelManagementError(409, "Name in use.", "A model with this name already exists. Pick another name, or remove the existing model first.")
  }
  const saved = credentials.filter(entry => entry.type === input.provider)
  if (input.credential) {
    if (saved.some(entry => entry.name === input.credential)) return input.credential
    throw new ModelManagementError(400, "Unknown key.", "That key is no longer saved for this provider. Refresh and try again.")
  }
  if (saved.length) return saved[0].name
  const source = models.find(model => model.type === input.provider)
  if (!source) throw new ModelManagementError(400, "Unknown provider.", "Add this provider first, then add its models.")
  try {
    await drain(await call(send, reuseProviderRequest(input.provider, source.id), signal))
  } catch (error) {
    if (error instanceof ModelManagementError && (error.statusCode === 400 || error.statusCode === 409)) {
      throw new ModelManagementError(error.statusCode, error.message,
        "Couldn’t reuse this provider’s existing key. Add the provider with its API key, then add models.")
    }
    throw error
  }
  return input.provider
}

export async function createModel(send: Send, input: GatewayModelInput, signal: AbortSignal) {
  const credential = await credentialFor(send, input, signal)
  await drain(await call(send, createModelRequest(input, credential), signal))
}

export async function deleteModel(send: Send, id: string, signal: AbortSignal) {
  await drain(await call(send, deleteModelRequest(id), signal))
}
