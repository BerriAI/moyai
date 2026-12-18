import { randomUUID } from "node:crypto"
import { extname } from "node:path"
import multipart from "@fastify/multipart"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { IMAGE_EXTENSIONS, MAX_UPLOAD_BYTES, MAX_UPLOADS, TEXT_EXTENSIONS, Upload, uploadError } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { UploadedFile } from "../db/attachments.js"
import type { Store } from "../db/store.js"
import { imageType } from "../image-type.js"
import { validUploadAccess } from "../runtime/delegation-access.js"

function badRequest(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 })
}

function matchesContent(name: string, data: Buffer) {
  if (TEXT_EXTENSIONS.test(name)) {
    if (data.includes(0)) return false
    try { new TextDecoder("utf-8", { fatal: true }).decode(data); return true } catch { return false }
  }
  const ext = extname(name).toLowerCase()
  if (IMAGE_EXTENSIONS.test(name)) return imageType(data) === `image/${ext === ".jpg" ? "jpeg" : ext.slice(1)}`
  if (ext === ".pdf") return data.subarray(0, 5).toString() === "%PDF-"
  if (ext === ".zip") return ["504b0304", "504b0506"].includes(data.subarray(0, 4).toString("hex"))
  return false
}

export async function parseMultipartMessage<T>(request: FastifyRequest, schema: z.ZodType<T>): Promise<{ input: T; files: UploadedFile[] }> {
  if (!request.isMultipart()) return { input: schema.parse(request.body ?? {}), files: [] }
  let payload: unknown = {}
  const files: UploadedFile[] = []
  try {
    for await (const part of request.parts()) {
      if (part.type === "field") {
        if (part.fieldname === "payload") {
          try { payload = JSON.parse(String(part.value)) } catch { badRequest("Invalid request payload.") }
        }
        continue
      }
      const data = await part.toBuffer()
      const name = part.filename
      const issue = uploadError({ name, size: data.length })
      if (issue) badRequest(`${name} — ${issue}`)
      if (!matchesContent(name, data)) badRequest(`${name} — File contents do not match the extension.`)
      files.push({ id: randomUUID(), name, size: data.length, data })
    }
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === "FST_REQ_FILE_TOO_LARGE") badRequest("Choose a file up to 50 MiB.")
    if (code === "FST_FILES_LIMIT") badRequest(`Attach up to ${MAX_UPLOADS} files per message.`)
    throw error
  }
  return { input: schema.parse(payload), files }
}

async function serve(reply: FastifyReply, store: Store, sessionId: string, id: string, uploads: unknown) {
  const file = Upload.array().parse(uploads ?? []).find(file => file.id === id)
  const stream = file && await store.attachments.read(sessionId, file.id)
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
  app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOADS, fields: 10 } })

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
