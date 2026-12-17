import { isUtf8 } from "node:buffer"
import { randomUUID } from "node:crypto"
import { extname } from "node:path"
import type { FastifyInstance, FastifyReply } from "fastify"
import { z } from "zod"
import { IMAGE_EXTENSIONS, MAX_UPLOAD_BYTES, uploadError } from "@moyai/shared"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { imageType } from "../image-type.js"
import { validUploadAccess } from "../runtime/delegation-access.js"

const fileId = z.string().uuid()
const uploadType = "application/vnd.moyai.upload"

function matchesFile(name: string, bytes: Buffer) {
  const ext = extname(name).toLowerCase()
  if (IMAGE_EXTENSIONS.test(name)) return imageType(bytes) === `image/${ext === ".jpg" ? "jpeg" : ext.slice(1)}`
  if (ext === ".pdf") return bytes.subarray(0, 5).toString() === "%PDF-"
  // Keep archives opaque. Only the sandbox may inspect their contents.
  if (ext === ".zip") return ["504b0304", "504b0506"].includes(bytes.subarray(0, 4).toString("hex"))
  return isUtf8(bytes) && !bytes.includes(0)
}

async function serve(reply: FastifyReply, store: Store, sessionId: string, id: string, runId?: string) {
  const file = await store.uploads.read(sessionId, id, runId)
  if (!file) return reply.code(404).send({ error: "Attachment not found." })
  const image = imageType(file.bytes)
  return reply.type(image ?? "application/octet-stream")
    .header("cache-control", "private, no-store")
    .header("x-content-type-options", "nosniff")
    .header("cross-origin-resource-policy", "same-origin")
    .header("content-security-policy", "default-src 'none'; sandbox")
    .header("x-moyai-extension", extname(file.name).toLowerCase())
    .header("content-disposition", image ? "inline" : `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
    .send(file.bytes)
}

export function registerUploads(app: FastifyInstance, config: AppConfig, store: Store) {
  const cleanup = setInterval(() => void store.uploads.prune().catch(error => app.log.warn({ err: error }, "Upload cleanup failed")), 15 * 60_000)
  cleanup.unref()
  app.addHook("onClose", async () => clearInterval(cleanup))
  app.register(async routes => {
    routes.addContentTypeParser(uploadType, { parseAs: "buffer" }, (_req, bytes, done) => done(null, bytes))
    routes.post("/api/uploads", { bodyLimit: MAX_UPLOAD_BYTES }, async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      const { name } = z.object({ name: z.string() }).parse(request.query)
      const bytes = request.body
      if (!Buffer.isBuffer(bytes)) return reply.code(415).send({ error: "Expected a file." })
      const upload = { id: randomUUID(), name, size: bytes.length }
      const error = uploadError(upload)
      if (error || !matchesFile(name, bytes)) return reply.code(400).send({ error: error ?? "File contents do not match the extension." })
      await store.uploads.save(user, upload, bytes)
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

  app.post<{ Params: { runId: string } }>("/api/internal/uploads/:runId", async (request, reply) => {
    const { runId } = request.params
    if (!validUploadAccess(config, runId, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || run.status !== "running") return reply.code(403).send()
    const { id } = z.object({ id: fileId }).parse(request.body)
    return serve(reply, store, run.sessionId, id, runId)
  })
}
