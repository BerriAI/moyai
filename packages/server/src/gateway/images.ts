import { randomUUID } from "node:crypto"
import type { z } from "zod"
import { imageFailureReasons, type ImageRequestSchema } from "@moyai/shared"
import { SignInRequired, type DelegatedGatewayLogin, type LoginRef } from "./login.js"

interface ImageCapabilities {
  mode?: string
  blocked?: boolean
  supported_endpoints?: string[]
}

interface Deployment {
  model_name: string
  model_info?: ImageCapabilities & { id?: string; key?: string; base_model?: string }
  litellm_params?: { model?: string }
}

export class ImageError extends Error {
  constructor(readonly statusCode: number, readonly reason: keyof typeof imageFailureReasons) {
    super(imageFailureReasons[reason])
  }
}

const unavailable = () => new ImageError(502, "invalid_image")

// LiteLLM's /v1/models reports mode but omits supported_endpoints. Only
// recognize canonical OpenAI models with /images/edits in its price map.
const imageEditors = new Set([
  "gpt-image-1", "gpt-image-1-mini", "gpt-image-2", "gpt-image-2-2026-04-21",
  "gpt-image-2.5-flare", "gpt-image-2.5-flare-2026-09-08",
  "gpt-image-2.5-sunburst", "gpt-image-2.5-sunburst-2026-09-08",
  "gpt-image-2.6-flare", "gpt-image-2.6-sunburst",
])

type Request = (path: string, init: RequestInit) => Promise<Response>
type ListedModel = ImageCapabilities & { id: string }

const isWildcard = (deployment: Deployment) =>
  deployment.model_name.includes("*") || deployment.litellm_params?.model?.includes("*")

type DeploymentVerification = { concrete: boolean; failure?: { error: unknown } }

function verifyImageDeployments(request: Request, infoPath: string, ids: Set<string>, signal: AbortSignal) {
  const verify = async (id: string) => {
    const response = await request(`${infoPath}?litellm_model_id=${encodeURIComponent(id)}`, { signal })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 400 || response.status === 404) return false
      throw new ImageError(response.status >= 400 ? response.status : 502, "catalog")
    }
    const { data } = await response.json() as { data: Deployment[] }
    if (!Array.isArray(data)) throw new ImageError(502, "catalog")
    const original = data.length === 1 ? data[0] : undefined
    return original?.model_info?.id === id && Boolean(original.model_name) && !isWildcard(original)
  }
  return new Map([...ids].map(id => [id, verify(id).then<DeploymentVerification, DeploymentVerification>(
    concrete => ({ concrete }),
    (error: unknown) => ({ concrete: false, failure: { error } }),
  )]))
}

// Some gateways expose Responses tools on the chat deployment without a separate image model.
async function imageModel(request: Request, chat: string, requested: string | undefined, operation: "generate" | "edit" | "either") {
  const lookup = (path: string) => request(path, { signal: AbortSignal.timeout(4000) })
  // Some inference gateways serve only the versioned routes.
  let infoPath = "/model/info"
  let info = await lookup(infoPath)
  if (info.status === 404) {
    await info.body?.cancel()
    infoPath = "/v1/model/info"
    info = await lookup(infoPath)
  }
  let deployments: Deployment[] = []
  if (info.ok) {
    deployments = (await info.json() as { data: Deployment[] }).data
    if (!Array.isArray(deployments)) throw new ImageError(502, "catalog")
  } else {
    await info.body?.cancel()
    if (info.status !== 404) throw new ImageError(info.status >= 400 ? info.status : 502, "catalog")
  }
  const active = deployments.filter(d => d.model_name === chat)
  const hosted = active.some(({ model_info: info }) =>
    !info?.blocked && (info?.mode === "responses" ||
      info?.supported_endpoints?.some(path => path === "/v1/responses" || path === "/responses")))
  if (!requested && hosted) return

  // /model/info can contain deployments invisible to this identity. Intersect
  // with the caller's own list, preserving the order returned by the gateway.
  const response = await lookup("/v1/models")
  if (!response.ok) {
    await response.body?.cancel()
    throw new ImageError(response.status >= 400 ? response.status : 502, "catalog")
  }
  const { data: models } = await response.json() as { data: ListedModel[] }
  const select = (edit: boolean) => directImageModel(request, infoPath, info.ok, deployments, models, requested, edit)
  if (operation !== "either") return select(operation === "edit")
  try {
    return await select(false)
  } catch (error) {
    if (!(error instanceof ImageError && error.reason === "no_model")) throw error
    return select(true)
  }
}

async function directImageModel(
  request: Request, infoPath: string, hasDeploymentInfo: boolean, deployments: Deployment[],
  models: ListedModel[], requested: string | undefined, edit: boolean,
) {
  const endpoint = edit ? "/images/edits" : "/images/generations"
  const supportsEndpoint = (paths: string[]) => paths.includes(endpoint) || paths.includes("/v1" + endpoint)
  const wildcardIds = new Set(deployments.filter(isWildcard).map(d => d.model_info?.id))
  wildcardIds.delete(undefined)
  const candidates = deployments.filter(deployment => {
    const info = deployment.model_info
    if (isWildcard(deployment) || wildcardIds.has(info?.id)) return false
    if (info?.mode !== "image_generation" || info.blocked) return false
    // Older catalogs only declare the mode. Do not assume they support edits.
    if (!info.supported_endpoints?.length) return !edit
    return supportsEndpoint(info.supported_endpoints)
  })

  const eligible = models.filter(({ id, mode, blocked, supported_endpoints }) => {
    if (!id || blocked || id === "default" || id.includes("*") || (requested && id !== requested)) return false
    // LiteLLM includes per-size price keys alongside callable models.
    if (/(?:^|\/)\d+-x-\d+\//.test(id)) return false
    if (supported_endpoints?.length && !supportsEndpoint(supported_endpoints)) return false
    if (hasDeploymentInfo) return candidates.some(d => d.model_name === id)
    if (mode !== "image_generation") return false
    if (!edit || supported_endpoints?.length) return true
    return imageEditors.has(id.replace(/^openai\//, ""))
  })
  const matches = eligible.map(({ id }) => ({ id, deployments: candidates.filter(d => d.model_name === id) }))
  // LiteLLM can replace both wildcard names in the listing. A shared ID
  // alone is inconclusive because named aliases can share one too.
  const ids = new Set<string>()
  for (const match of matches) {
    for (const { model_info } of match.deployments) if (model_info?.id) ids.add(model_info.id)
    if (!match.deployments.length || (!edit && match.deployments.some(d => !d.model_info?.id))) break
  }
  const unused = new AbortController()
  const verified = verifyImageDeployments(request, infoPath, ids, AbortSignal.any([unused.signal, AbortSignal.timeout(4000)]))
  let firstFailure: { error: unknown } | undefined
  const verification = async ({ model_info }: Deployment): Promise<DeploymentVerification | undefined> => {
    const result = model_info?.id ? await verified.get(model_info.id) : { concrete: true }
    if (result?.failure) firstFailure ??= result.failure
    return result
  }
  // The edits adapter forwards response_format even with drop_params.
  // GPT Image always returns bytes and rejects that field, including behind an alias.
  const isGptImage = (name?: string) => name && /(?:^|\/)gpt-image(?:-|$)/i.test(name)
  try {
    for (const { id, deployments } of matches) {
      let usable = !deployments.length
      for (const deployment of deployments) {
        if ((await verification(deployment))?.concrete) {
          usable = true
          break
        }
      }
      if (!usable) continue
      let inlineOnly = edit && Boolean(isGptImage(id))
      if (edit && !inlineOnly) {
        let uncertain = false
        for (const deployment of deployments) {
          const { model_info, litellm_params } = deployment
          if (![model_info?.key, model_info?.base_model, litellm_params?.model].some(isGptImage)) continue
          const result = await verification(deployment)
          if (result?.failure) uncertain = true
          if (result?.concrete) {
            inlineOnly = true
            break
          }
        }
        if (uncertain && !inlineOnly) continue
      }
      return { id, inlineOnly }
    }
    if (firstFailure) throw firstFailure.error
    throw new ImageError(403, "no_model")
  } finally {
    unused.abort()
  }
}

export async function checkImageModelEligibility(
  login: DelegatedGatewayLogin, access: LoginRef, chat: string, headers = new Headers(), timeoutMs = 8000,
): Promise<boolean | undefined> {
  const deadline = AbortSignal.timeout(timeoutMs)
  const request: Request = (path, init) => login.request(access.userId, path, {
    ...init, headers, signal: init.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
  }, access.revision)
  try {
    await imageModel(request, chat, undefined, "either")
    return true
  } catch (error) {
    if (error instanceof ImageError && error.reason === "no_model") return false
    return undefined
  }
}

// Accept inline raster data only. Never fetch an image URL provided by a model.
async function readImage(response: Response, direct: boolean) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    const status = response.status
    if (status === 401 || status === 403) throw new ImageError(status, "denied")
    if (status === 429) throw new ImageError(status, "rate_limit")
    if (status === 408 || status === 504) throw new ImageError(status, "timeout")
    if (status >= 400) throw new ImageError(status, status < 500 ? "rejected" : "upstream")
    throw unavailable()
  }
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    // Bound the buffered JSON, including base64 expansion of a full-resolution image.
    if (length > 64 * 1024 * 1024) throw unavailable()
    chunks.push(chunk)
  }
  const data = JSON.parse(Buffer.concat(chunks, length).toString()) as {
    data?: Array<{ b64_json?: string }>
    output?: Array<{ type: string; result?: string }>
  }
  const encoded = direct ? data.data?.[0]?.b64_json : data.output?.find(item => item.type === "image_generation_call")?.result
  if (!direct && !encoded) throw new ImageError(502, "no_image")
  const image = decodeRaster(encoded)
  if (!image) throw unavailable()
  return { name: `image-${randomUUID()}.${image.format}`, bytes: image.bytes, type: `image/${image.format}` }
}

function decodeRaster(encoded?: string) {
  if (typeof encoded !== "string") return
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.toString("base64") !== encoded) return
  const format = rasterFormat(bytes)
  if (format) return { bytes, format }
}

function rasterFormat(bytes: Buffer) {
  if (bytes.length < 32) return
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      bytes.toString("latin1", 12, 16) === "IHDR" && bytes.subarray(-8).equals(Buffer.from("49454e44ae426082", "hex"))) return "png"
  if (bytes.readUInt16BE() === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return "jpeg"
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" &&
      bytes.readUInt32LE(4) === bytes.length - 8) return "webp"
}

export async function generateImage(
  login: DelegatedGatewayLogin, access: LoginRef, chat: string, input: z.infer<typeof ImageRequestSchema>,
  headers: Headers, signal: AbortSignal,
) {
  const request: Request = (path, init) => login.request(access.userId, path, {
    ...init, headers, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
  }, access.revision)
  try {
    const { prompt, quality, image_model, referenceBase64 } = input
    const sources = typeof referenceBase64 === "string" ? [referenceBase64] : referenceBase64 ?? []
    const references = sources.map(base64 => {
      const image = decodeRaster(base64)
      if (!image) throw new ImageError(400, "invalid_reference")
      return { ...image, base64 }
    })
    const direct = await imageModel(request, chat, image_model, references.length ? "edit" : "generate").catch(error => {
      if (error instanceof SignInRequired || error instanceof ImageError) throw error
      if (error instanceof DOMException && error.name === "TimeoutError") throw new ImageError(504, "catalog_timeout")
      throw new ImageError(502, "catalog")
    })
    // Exactly one generation request. A refusal or timeout must not trigger
    // a second charge, a model switch, or a retry under a different account.
    if (direct && references.length) {
      const form = new FormData()
      form.set("model", direct.id)
      if (!direct.inlineOnly) {
        form.set("response_format", "b64_json")
        form.set("drop_params", "true")
      }
      form.set("prompt", prompt)
      if (quality) form.set("quality", quality)
      const multiple = references.length > 1
      for (const [index, reference] of references.entries()) {
        const file = new Blob([reference.bytes], { type: "image/" + reference.format })
        const name = multiple ? `reference-${index + 1}` : "reference"
        form.append(multiple ? "image[]" : "image", file, `${name}.${reference.format}`)
      }
      return await readImage(await request("/v1/images/edits", { method: "POST", body: form }), true)
    }
    // Some providers default to temporary URLs, while GPT Image always
    // returns bytes and rejects response_format. LiteLLM's image adapter
    // drops unsupported optional parameters before calling that provider.
    const body = direct ? { model: direct.id, prompt, quality, response_format: "b64_json", drop_params: true } : {
      model: chat, store: false,
      input: references.length ? [{ role: "user", content: [
        { type: "input_text", text: prompt },
        ...references.map(({ format, base64 }) => ({
          type: "input_image", image_url: `data:image/${format};base64,${base64}`,
        })),
      ] }] : prompt,
      tools: [{ type: "image_generation", quality }],
      tool_choice: { type: "image_generation" }, max_tool_calls: 1,
    }
    headers.set("content-type", "application/json")
    const response = await request(direct ? "/v1/images/generations" : "/v1/responses", {
      method: "POST", body: JSON.stringify(body),
    })
    return await readImage(response, Boolean(direct))
  } catch (error) {
    if (error instanceof SignInRequired || error instanceof ImageError) throw error
    if (error instanceof DOMException && error.name === "TimeoutError") throw new ImageError(504, "timeout")
    if (error instanceof SyntaxError) throw unavailable()
    throw new ImageError(502, "transport")
  }
}
