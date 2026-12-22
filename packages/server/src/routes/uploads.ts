import { randomUUID } from "node:crypto"
import { extname } from "node:path"
import { Readable } from "node:stream"
import type { FastifyInstance, FastifyReply } from "fastify"
import { z } from "zod"
import { IMAGE_EXTENSIONS, TEXT_EXTENSIONS, UPLOAD_CONTENT_TYPE, Upload, uploadError, uploadOwner } from "@moyai/shared"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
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

// Check the type as the bytes arrive, before any of the file is published.
export async function* checked(name: string, body: Readable) {
  const decoder = TEXT_EXTENSIONS.test(name) && new TextDecoder("utf-8", { fatal: true })
  const invalid = () => Object.assign(new Error("File contents do not match the extension."), { statusCode: 400 })
  // The first network read can be shorter than a file signature.
  let head: Buffer | undefined = Buffer.alloc(0)
  for await (let bytes of body.iterator({ destroyOnReturn: false })) {
    if (decoder) {
      if (bytes.includes(0)) throw invalid()
      try { decoder.decode(bytes, { stream: true }) } catch { throw invalid() }
    } else if (head) {
      bytes = head = Buffer.concat([head, bytes])
      if (head.length < 16) continue
      if (!matchesHeader(name, head)) throw invalid()
      head = undefined
    }
    yield bytes
  }
  if (decoder) {
    try { decoder.decode() } catch { throw invalid() }
  } else if (head) {
    if (!matchesHeader(name, head)) throw invalid()
    yield head
  }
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
  app.register(async routes => {
    // Take the file as a stream, so its declared length is checked before any byte is read.
    routes.addContentTypeParser(UPLOAD_CONTENT_TYPE, (_request, body, done) => done(null, body))
    routes.post("/api/uploads", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      const owner = request.headers["x-moyai-upload-owner"]
      if (owner !== undefined && owner !== uploadOwner(user)) {
        return reply.code(409).send({ error: "Account or team changed. Reload before attaching files." })
      }
      const { name } = z.object({ name: z.string() }).parse(request.query)
      const { body } = request
      const file = { id: randomUUID(), name, size: Number(request.headers["content-length"]) }
      if (!(body instanceof Readable) || !Number.isSafeInteger(file.size)) return reply.code(400).send({ error: "Expected a file." })
      const error = uploadError(file)
      if (error) return reply.code(400).send({ error })
      // Stopping the upload in the composer closes the connection.
      const stopped = new AbortController()
      reply.raw.once("close", () => stopped.abort())
      try {
        await store.attachments.draft(user, file, { size: file.size, signal: stopped.signal, read: async () => Readable.from(checked(name, body)) })
      } catch (error) {
        // Read the rest of a rejected file. The browser only receives the reason once it has finished sending.
        // A listener keeps reading once the content check lets go of the request, which resume() alone does not.
        body.on("data", () => {})
        throw error
      }
      return reply.code(201).send(file)
    })
  })
  app.delete<{ Params: { id: string } }>("/api/uploads/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    await store.attachments.discard(user, z.string().uuid().parse(request.params.id))
    return { ok: true }
  })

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
