import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { extname } from "node:path"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { IMAGE_EXTENSIONS, TEXT_EXTENSIONS, Upload, uploadError } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { WebUpload } from "../db/attachments.js"
import type { Store } from "../db/store.js"
import { imageType } from "../image-type.js"
import { validUploadAccess } from "../runtime/delegation-access.js"

function matchesHeader(name: string, bytes: Buffer) {
  const ext = extname(name).toLowerCase()
  if (IMAGE_EXTENSIONS.test(name)) return imageType(bytes) === `image/${ext === ".jpg" ? "jpeg" : ext.slice(1)}`
  if (ext === ".pdf") return bytes.subarray(0, 5).toString() === "%PDF-"
  // Keep archives opaque. Only the sandbox may inspect their contents.
  if (ext === ".zip") return ["504b0304", "504b0506"].includes(bytes.subarray(0, 4).toString("hex"))
  return false
}

// Only the multipart parser supplies file paths. JSON messages carry no upload references.
export async function readMessage(request: FastifyRequest) {
  if (!request.isMultipart?.()) return { body: request.body, uploads: undefined }
  const { files, values } = await request.saveRequestFiles()
  const field = z.object({ value: z.string(), valueTruncated: z.literal(false) }).parse(values.message)
  let body: unknown
  try { body = JSON.parse(field.value) } catch { throw Object.assign(new Error("Invalid message."), { statusCode: 400 }) }
  const { operationKey } = z.object({ operationKey: z.string().min(1).max(256) }).parse(body)
  const uploads: WebUpload[] = []
  for (const { filename: name, filepath } of files) {
    const hash = createHash("sha256").update(JSON.stringify([operationKey, uploads.length, name]))
    const decoder = TEXT_EXTENSIONS.test(name) && new TextDecoder("utf-8", { fatal: true })
    const invalid = () => Object.assign(new Error("File contents do not match the extension."), { statusCode: 400 })
    let size = 0
    for await (const bytes of createReadStream(filepath)) {
      if (!decoder && !size && !matchesHeader(name, bytes)) throw invalid()
      if (decoder) {
        if (bytes.includes(0)) throw invalid()
        try { decoder.decode(bytes, { stream: true }) } catch { throw invalid() }
      }
      hash.update(bytes)
      size += bytes.length
    }
    if (decoder) {
      try { decoder.decode() } catch { throw invalid() }
    }
    const error = uploadError({ name, size })
    if (error) throw Object.assign(new Error(error), { statusCode: 400 })
    uploads.push({ file: { id: hash.digest("hex"), name, size }, read: async () => createReadStream(filepath) })
  }
  if (!uploads.length) throw Object.assign(new Error("Expected an attachment."), { statusCode: 400 })
  return { body, uploads }
}

async function serve(reply: FastifyReply, store: Store, sessionId: string, id: string, uploads: unknown) {
  const file = Upload.array().parse(uploads ?? []).find(file => file.id === id)
  const stream = file && await store.attachments.read(sessionId, `web:${file.id}`)
  if (!file || !stream) return reply.code(404).send({ error: "Attachment not found." })
  const image = imageType(stream.head)
  return reply.type(image ?? "application/octet-stream")
    .header("content-length", file.size)
    .header("cache-control", "private, no-store")
    .header("x-content-type-options", "nosniff")
    .header("cross-origin-resource-policy", "same-origin")
    .header("content-security-policy", "default-src 'none'; sandbox")
    .header("x-moyai-extension", extname(file.name).toLowerCase())
    .header("content-disposition", image ? "inline" : `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
    .send(stream.body)
}

export function registerUploads(app: FastifyInstance, config: AppConfig, store: Store) {
  app.get<{ Params: { id: string; fileId: string } }>("/api/sessions/:id/uploads/:fileId", async (request, reply) => {
    const { id, fileId } = request.params
    const { seq } = z.object({ seq: z.coerce.number().int().positive() }).parse(request.query)
    const [event] = await store.listEvents(id, seq - 1, 1, seq)
    return serve(reply, store, id, fileId, event?.payload.uploads)
  })

  app.post("/api/internal/uploads", async (request, reply) => {
    const { runId, id } = z.object({ runId: z.string().min(1), id: z.string().min(1) }).parse(request.body)
    if (!validUploadAccess(config, runId, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || run.status !== "running") return reply.code(403).send()
    const turn = await store.turnStart(run.sessionId, run.id)
    return serve(reply, store, run.sessionId, id, turn?.uploads)
  })
}
