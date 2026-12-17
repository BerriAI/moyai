import { randomUUID } from "node:crypto"
import { extname } from "node:path"
import { Readable } from "node:stream"
import type { FastifyInstance, FastifyReply } from "fastify"
import { z } from "zod"
import { IMAGE_EXTENSIONS, TEXT_EXTENSIONS, type Upload, uploadError } from "@moyai/shared"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { attachmentChunks } from "../db/attachments.js"
import type { Store } from "../db/store.js"
import { imageType } from "../image-type.js"
import { validUploadAccess } from "../runtime/delegation-access.js"

const fileId = z.string().uuid()
const uploadType = "application/vnd.moyai.upload"

function matchesHeader(name: string, bytes: Buffer) {
  const ext = extname(name).toLowerCase()
  if (IMAGE_EXTENSIONS.test(name)) return imageType(bytes) === `image/${ext === ".jpg" ? "jpeg" : ext.slice(1)}`
  if (ext === ".pdf") return bytes.subarray(0, 5).toString() === "%PDF-"
  // Keep archives opaque. Only the sandbox may inspect their contents.
  if (ext === ".zip") return ["504b0304", "504b0506"].includes(bytes.subarray(0, 4).toString("hex"))
  return false
}

async function* validatedChunks({ name, size }: Upload, body: Readable, signal: AbortSignal) {
  const decoder = TEXT_EXTENSIONS.test(name) && new TextDecoder("utf-8", { fatal: true })
  const invalid = () => Object.assign(new Error("File contents do not match the extension."), { statusCode: 400 })
  let received = 0
  for await (const bytes of attachmentChunks(body, size, signal)) {
    if (!decoder && !received && !matchesHeader(name, bytes)) throw invalid()
    received += bytes.length
    if (decoder) {
      if (bytes.includes(0)) throw invalid()
      // A UTF-8 character may straddle two storage chunks.
      try { decoder.decode(bytes, { stream: received < size }) } catch { throw invalid() }
    }
    yield bytes
  }
}

async function serve(reply: FastifyReply, store: Store, sessionId: string, id: string, runId?: string) {
  const file = await store.uploads.read(sessionId, id, runId)
  if (!file) return reply.code(404).send({ error: "Attachment not found." })
  const image = imageType(file.head)
  return reply.type(image ?? "application/octet-stream")
    .header("content-length", file.size)
    .header("cache-control", "private, no-store")
    .header("x-content-type-options", "nosniff")
    .header("cross-origin-resource-policy", "same-origin")
    .header("content-security-policy", "default-src 'none'; sandbox")
    .header("x-moyai-extension", extname(file.name).toLowerCase())
    .header("content-disposition", image ? "inline" : `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
    .send(file.body)
}

export function registerUploads(app: FastifyInstance, config: AppConfig, store: Store) {
  const cleanup = setInterval(() => void store.uploads.prune().catch(error => app.log.warn({ err: error }, "Upload cleanup failed")), 15 * 60_000)
  cleanup.unref()
  app.addHook("onClose", async () => clearInterval(cleanup))
  app.register(async routes => {
    routes.addContentTypeParser(uploadType, (_req, stream, done) => done(null, stream))
    routes.post("/api/uploads", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      const { name } = z.object({ name: z.string() }).parse(request.query)
      if (!(request.body instanceof Readable)) return reply.code(415).send({ error: "Expected a file." })
      const size = Number(request.headers["content-length"])
      if (!Number.isSafeInteger(size) || size < 0) return reply.code(411).send({ error: "File length required." })
      const upload = { id: randomUUID(), name, size }
      const error = uploadError(upload)
      if (error) return reply.code(400).send({ error })
      const controller = new AbortController()
      reply.raw.once("close", () => controller.abort())
      await store.uploads.save(user, upload, validatedChunks(upload, request.body, controller.signal))
      return reply.code(201).send(upload)
    })
  })
  app.delete<{ Params: { fileId: string } }>("/api/uploads/:fileId", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    await store.uploads.remove(user, fileId.parse(request.params.fileId))
    return { ok: true }
  })

  // Session routes enforce ownership before serving the transcript or any of its files.
  app.get<{ Params: { id: string; fileId: string } }>("/api/sessions/:id/uploads/:fileId", (request, reply) =>
    serve(reply, store, request.params.id, fileId.parse(request.params.fileId)))

  app.post("/api/internal/uploads", async (request, reply) => {
    const { runId, id } = z.object({ runId: z.string().min(1), id: fileId }).parse(request.body)
    if (!validUploadAccess(config, runId, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || run.status !== "running") return reply.code(403).send()
    return serve(reply, store, run.sessionId, id, runId)
  })
}
