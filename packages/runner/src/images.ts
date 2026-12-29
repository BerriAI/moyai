import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerTurnMcp } from "./turn-mcp.js"
import { z } from "zod"
import {
  GATEWAY_REQUEST_BYTES, GeneratedImageName, imageFailureReasons, ImageRequestSchema, MAX_IMAGE_REFERENCES,
  type RunnerStreamEvent, type RunnerTurnRequest,
} from "@moyai/shared"
import { openAttachment } from "./attachments.js"
import { shareLocation } from "./local-project.js"
import { configuredRelay, configuredServer } from "./relay.js"
import { agentFileMode } from "./agent-isolation.js"
import { failedTool } from "./tool-errors.js"

type Emit = (event: RunnerStreamEvent) => void

async function readReference(workspace: string, path: string, budget: number, project?: string) {
  const at = shareLocation(workspace, path, project)
  const { handle, size } = await openAttachment(at.root, at.path)
  try {
    if (!size || 4 * Math.ceil(size / 3) > budget) return
    const bytes = Buffer.alloc(size)
    if ((await handle.read(bytes)).bytesRead === size) return bytes.toString("base64")
  } finally { await handle.close() }
}

function imageMcp(endpoint: string, credential: string, workspace: string, signal: AbortSignal, emit: Emit, project?: string) {
  const server = new McpServer({ name: "images", version: "1.0.0" })
  server.registerTool("generate_image", {
    description: "Generate one image using LiteLLM. Saves a workspace file and shows a private preview in Moyai. Use the path for further work or an explicit attachment. Before retrying, check for an existing result and resolve the cause of the failure.",
    inputSchema: {
      ...ImageRequestSchema.omit({ referenceBase64: true }).shape,
      reference_image: z.string().min(1).optional().describe("Workspace path to a PNG, JPEG or WebP to edit or use as a visual reference."),
      reference_images: z.array(z.string().min(1)).min(1).max(MAX_IMAGE_REFERENCES).optional()
        .describe("Ordered workspace paths to PNG, JPEG or WebP images to use together. Use either reference_images or reference_image."),
      image_model: ImageRequestSchema.shape.image_model.describe("Only if requested, the name of a direct image deployment. Defaults to the current model’s image tool or an available image deployment."),
    },
  }, async ({ prompt, quality, image_model, reference_image, reference_images }, extra) => {
    if (reference_image && reference_images) {
      return failedTool("image.invalid_reference_input", "Supply either reference_image or reference_images.")
    }
    const paths = reference_images ?? (reference_image ? [reference_image] : [])
    const active = AbortSignal.any([signal, extra.signal])
    try {
      const input: z.infer<typeof ImageRequestSchema> = { prompt, quality, image_model }
      if (paths.length) {
        // Reserve the JSON envelope first. Base64 needs no escaping and costs one byte per character.
        const placeholders = paths.length === 1 ? "" : paths.map(() => "")
        let remaining = GATEWAY_REQUEST_BYTES - Buffer.byteLength(JSON.stringify({ ...input, referenceBase64: placeholders }))
        const references: string[] = []
        for (const path of paths) {
          active.throwIfAborted()
          const image = await readReference(workspace, path, remaining, project).catch(() => undefined)
          if (!image) return failedTool("image.reference_unreadable", "Choose readable workspace images that fit together in the gateway request.")
          references.push(image)
          remaining -= image.length
        }
        input.referenceBase64 = references.length === 1 ? references[0] : references
      }
      active.throwIfAborted()
      const response = await fetch(endpoint, {
        method: "POST", body: JSON.stringify(input), redirect: "error", signal: active,
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      })
      const name = GeneratedImageName.safeParse(response.headers.get("x-moyai-image"))
      if (!response.ok || !name.success) {
        await response.body?.cancel()
        const reason = response.headers.get("x-moyai-image-error") as keyof typeof imageFailureReasons | null
        if (reason && Object.hasOwn(imageFailureReasons, reason)) {
          const detail = imageFailureReasons[reason]
          if (reason === "no_model") return failedTool("image.no_model", `${detail} Don’t retry without asking.`)
          return failedTool(`image.${reason}`, `Image request failed (HTTP ${response.status}). ${detail} Don’t retry without asking.`)
        }
        if (paths.length && response.status === 400) return failedTool("image.invalid_reference", imageFailureReasons.invalid_reference)
        if (response.status === 401 || response.status === 403) return failedTool("image.denied", imageFailureReasons.denied)
        if (response.status === 429) return failedTool("image.rate_limit", imageFailureReasons.rate_limit)
        const errorClass = response.ok ? "image.invalid_relay_response"
          : response.status === 408 || response.status === 504 ? "image.timeout" : "image.relay_failed"
        return failedTool(errorClass,
          `Moyai’s image relay returned no image (HTTP ${response.status}). Check Moyai for a result and retry only if you can resolve the failure without creating a duplicate.`)
      }
      active.throwIfAborted()
      emit({ type: "generated_image", name: name.data })
      const path = join(workspace, name.data)
      try {
        const image = new Uint8Array(await response.arrayBuffer())
        active.throwIfAborted()
        await writeFile(path, image, { flag: "wx", mode: agentFileMode, signal: active })
      } catch {
        return failedTool("image.workspace_copy_failed", "The image is in Moyai, but the workspace copy failed. Don’t regenerate it.")
      }
      return { content: [{ type: "text", text: `Saved ${path}. A private preview and download are already visible in Moyai.` }] }
    } catch {
      return failedTool(active.aborted ? "image.cancelled" : "image.transport",
        "Image generation was interrupted. Check Moyai before trying again.")
    }
  })
  return server
}

export function registerImages(app: FastifyInstance, workspace: string, serverUrl?: string, project?: string) {
  const relay = configuredRelay(serverUrl)
  const mcp = registerTurnMcp(app, "/images/mcp")
  return {
    begin(req: RunnerTurnRequest, abort: AbortSignal, emit: Emit) {
      const credential = req.gatewayImageToken
      if (!credential || !relay || relay !== configuredServer(req.gatewayBaseUrl)) return
      return mcp.begin(abort, signal => imageMcp(relay + "/images/generations", credential, workspace, signal, emit, project))
    },
    end: mcp.end,
  }
}
