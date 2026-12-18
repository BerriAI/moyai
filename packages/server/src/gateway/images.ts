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
  model_info?: ImageCapabilities & { key?: string; base_model?: string }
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

// Look up capabilities only when the tool is called. Some gateways expose
// Responses tools on the chat deployment without a separate image model.
async function imageModel(request: Request, chat: string, requested: string | undefined, edit: boolean) {
  const lookup = (path: string) => request(path, { signal: AbortSignal.timeout(4000) })
  // Some inference gateways serve only the versioned routes.
  let info = await lookup("/model/info")
  if (info.status === 404) {
    await info.body?.cancel()
    info = await lookup("/v1/model/info")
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
  const endpoint = edit ? "/images/edits" : "/images/generations"
  const supportsEndpoint = (paths: string[]) => paths.includes(endpoint) || paths.includes("/v1" + endpoint)
  const candidates = deployments.filter(({ model_info: info }) => {
    if (info?.mode !== "image_generation" || info.blocked) return false
    // Older catalogs only declare the mode. Do not assume they support edits.
    if (!info.supported_endpoints?.length) return !edit
    return supportsEndpoint(info.supported_endpoints)
  })

  // /model/info can contain deployments invisible to this identity. Intersect
  // with the caller's own list, preserving the order returned by the gateway.
  const response = await lookup("/v1/models")
  if (!response.ok) {
    await response.body?.cancel()
    throw new ImageError(response.status >= 400 ? response.status : 502, "catalog")
  }
  const models = (await response.json() as { data: Array<ImageCapabilities & { id: string }> }).data
  const known = new Set(deployments.map(d => d.model_name))
  const selected = models.find(({ id, mode, blocked, supported_endpoints }) => {
    if (!id || blocked || id === "default" || id.includes("*") || (requested && id !== requested)) return false
    // LiteLLM includes per-size price keys alongside callable models.
    if (/(?:^|\/)\d+-x-\d+\//.test(id)) return false
    if (supported_endpoints?.length && !supportsEndpoint(supported_endpoints)) return false
    if (known.has(id)) return candidates.some(d => d.model_name === id)
    if (mode !== "image_generation") return false
    if (!edit || supported_endpoints?.length) return true
    return info.status === 404 && imageEditors.has(id.replace(/^openai\//, ""))
  })
  if (!selected) throw new ImageError(403, "no_model")
  // The edits adapter forwards response_format even with drop_params.
  // GPT Image always returns bytes and rejects that field, including behind an alias.
  const isGptImage = (name?: string) => name && /(?:^|\/)gpt-image(?:-|$)/i.test(name)
  const inlineOnly = edit && (isGptImage(selected.id) || candidates.some(d => d.model_name === selected.id &&
    [d.model_info?.key, d.model_info?.base_model, d.litellm_params?.model].some(isGptImage)))
  return { id: selected.id, inlineOnly }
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
    const direct = await imageModel(request, chat, image_model, references.length > 0).catch(error => {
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
