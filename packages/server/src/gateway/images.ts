import { randomUUID } from "node:crypto"
import type { z } from "zod"
import type { ImageRequestSchema } from "@moyai/shared"
import { SignInRequired, type DelegatedGatewayLogin, type LoginRef } from "./login.js"

interface Deployment {
  model_name: string
  model_info?: { mode?: string; blocked?: boolean; supported_endpoints?: string[]; key?: string; base_model?: string }
  litellm_params?: { model?: string }
}

export class ImageError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message) }
}

const unavailable = () => new ImageError(502, "LiteLLM didn’t return a usable image.")
const denied = () => new ImageError(403, "Image generation is unavailable for this account or model.")

type Request = (path: string, init: RequestInit) => Promise<Response>

// Look up capabilities only when the tool is called. Some gateways expose
// Responses tools on the chat deployment without a separate image model.
async function imageModel(request: Request, chat: string, requested: string | undefined, edit: boolean) {
  const lookup = (path: string) => request(path, { signal: AbortSignal.timeout(4000) })
  const deployments = await lookup("/model/info").then(async response => {
    if (!response.ok) {
      await response.body?.cancel()
      return []
    }
    return (await response.json() as { data?: Deployment[] }).data ?? []
  }).catch(error => {
    if (error instanceof SignInRequired) throw error
    return []
  })
  const active = deployments.filter(d => d.model_name === chat)
  const hosted = active.some(({ model_info: info }) =>
    !info?.blocked && (info?.mode === "responses" ||
      info?.supported_endpoints?.some(path => path === "/v1/responses" || path === "/responses")))
  if (!requested && (!active.length || hosted)) return
  const endpoint = edit ? "/images/edits" : "/images/generations"
  const candidates = deployments.filter(({ model_info: info }) => {
    if (info?.mode !== "image_generation" || info.blocked) return false
    // Older catalogs only declare the mode. Do not assume they support edits.
    if (!info.supported_endpoints?.length) return !edit
    return info.supported_endpoints.some(path => path === endpoint || path === "/v1" + endpoint)
  })
  if (!candidates.length) throw denied()

  // /model/info can contain deployments invisible to this identity. Intersect
  // with the caller's own list, preserving the order returned by the gateway.
  const response = await lookup("/v1/models")
  if (!response.ok) {
    await response.body?.cancel()
    throw denied()
  }
  const models = (await response.json() as { data: { id: string }[] }).data
  const selected = models.find(({ id }) => id && id !== "default" && !id.includes("*") &&
    (!requested || id === requested) && candidates.some(d => d.model_name === id))
  if (!selected) throw denied()
  // The edits adapter forwards response_format even with drop_params.
  // GPT Image always returns bytes and rejects that field, including behind an alias.
  const inlineOnly = edit && candidates.some(d => d.model_name === selected.id &&
    [d.model_name, d.model_info?.key, d.model_info?.base_model, d.litellm_params?.model]
      .some(name => name && /(?:^|\/)gpt-image(?:-|$)/i.test(name)))
  return { id: selected.id, inlineOnly }
}

// Accept inline raster data only. Never fetch an image URL provided by a model.
async function readImage(response: Response, direct: boolean) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if ([401, 403].includes(response.status)) throw denied()
    if (response.status === 429) throw new ImageError(429, "LiteLLM’s image limit was reached.")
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
    const reference = decodeRaster(referenceBase64)
    if (referenceBase64 !== undefined && !reference) throw new ImageError(400, "Invalid reference image.")
    const direct = await imageModel(request, chat, image_model, Boolean(reference))
    // Exactly one generation request. A refusal or timeout must not trigger
    // a second charge, a model switch, or a retry under a different account.
    if (direct && reference) {
      const form = new FormData()
      form.set("model", direct.id)
      if (!direct.inlineOnly) {
        form.set("response_format", "b64_json")
        form.set("drop_params", "true")
      }
      form.set("prompt", prompt)
      if (quality) form.set("quality", quality)
      const file = new Blob([reference.bytes], { type: "image/" + reference.format })
      form.set("image", file, "reference." + reference.format)
      return await readImage(await request("/v1/images/edits", { method: "POST", body: form }), true)
    }
    // Some providers default to temporary URLs, while GPT Image always
    // returns bytes and rejects response_format. LiteLLM's image adapter
    // drops unsupported optional parameters before calling that provider.
    const body = direct ? { model: direct.id, prompt, quality, response_format: "b64_json", drop_params: true } : {
      model: chat, store: false,
      input: reference ? [{ role: "user", content: [
        { type: "input_text", text: prompt },
        { type: "input_image", image_url: `data:image/${reference.format};base64,${referenceBase64}` },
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
    throw unavailable()
  }
}
