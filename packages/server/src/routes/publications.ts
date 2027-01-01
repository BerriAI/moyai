import { createHmac, randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import type { FastifyInstance } from "fastify"
import {
  ArtifactPath, ArtifactPublication, MAX_ARTIFACT_BYTES, MAX_SHARED_FILE_PREFIX_BYTES, MAX_SHARED_VIDEO_BYTES, MEDIA_SNIFF_BYTES, PreviewName, PreviewPort,
  PreviewPorts, PreviewPublication, SharedFile, SharedFileUpload, TEXT_EXTENSIONS, sharedMediaInfo, sharedMediaType,
} from "@moyai/shared"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { imageType } from "../image-type.js"
import { validPublicationAccess } from "../runtime/delegation-access.js"
import { getRequestUser } from "../auth/auth.js"
import { stripTrailingSlashes } from "../gateway/url.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"

const maxEncodedBytes = 4 * Math.ceil(MAX_ARTIFACT_BYTES / 3)
const publication = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("artifact"), writerEpoch: z.number().int().positive(),
    path: ArtifactPath, content: z.string().max(maxEncodedBytes),
  }),
  z.object({
    kind: z.literal("preview"), writerEpoch: z.number().int().positive(), name: PreviewName,
    port: PreviewPort.optional(), ports: PreviewPorts.optional(),
  }),
])

export function previewId(secret: string, sessionId: string, name: string) {
  const hash = createHmac("sha256", secret).update(`preview-id\0${sessionId}\0${name.toLowerCase()}`).digest("hex")
  return hash.slice(0, 32) + "-" + hash.slice(32, 48)
}

export async function publishedPreview(store: Store, sessionId: string, id: string) {
  if (!PreviewPublication.shape.id.safeParse(id).success) return
  const payload = await store.lastPublication(sessionId, "preview_published", id)
  const parsed = PreviewPublication.safeParse(payload)
  if (parsed.success) return parsed.data
}

// Read exactly the JSON prefix, and leave the file bytes in the stream.
async function readPrefix(stream: Readable, length: number) {
  const prefix = Buffer.alloc(length)
  let offset = 0
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    const count = chunk.copy(prefix, offset)
    offset += count
    if (offset !== length) continue
    if (count < chunk.length) stream.unshift(chunk.subarray(count))
    return prefix
  }
}

// Read up to the sniffing window without consuming it.
async function peek(stream: Readable, size: number) {
  const want = Math.min(size, MEDIA_SNIFF_BYTES)
  const parts: Buffer[] = []
  let length = 0
  if (want) for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    parts.push(chunk)
    if ((length += chunk.length) >= want) break
  }
  const head = Buffer.concat(parts, length)
  if (length) stream.unshift(head)
  return head
}

export function registerPublications(app: FastifyInstance, config: AppConfig, store: Store, orchestrator: SessionOrchestrator) {
  // The run must still be the session's live writer in its current sandbox.
  async function liveRun(runId: string, writerEpoch: number, authorization: string | undefined) {
    if (!validPublicationAccess(config, runId, writerEpoch, authorization)) return 401
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || run.status !== "running") return 403
    const session = await store.getSession(run.sessionId)
    if (!session?.sandboxId || session.writerEpoch !== writerEpoch ||
        run.sandboxId !== session.sandboxId || run.writerEpoch !== writerEpoch) return 409
    return { run, session }
  }
  const stillLive = async (session: { id: string; sandboxId: string | null; writerEpoch: number }) => {
    const current = await store.getSession(session.id)
    return current?.sandboxId === session.sandboxId && current.writerEpoch === session.writerEpoch
  }

  app.post<{ Params: { runId: string } }>("/api/internal/publications/:runId", {
    bodyLimit: maxEncodedBytes + 2048,
  }, async (request, reply) => {
    const { runId } = request.params
    const data = publication.parse(request.body)
    const live = await liveRun(runId, data.writerEpoch, request.headers.authorization)
    if (typeof live === "number") return reply.code(live).send()
    const { run, session } = live
    if (data.kind === "preview") {
      if (!config.previewDomain) return reply.code(404).send()
      const ports = data.ports ?? (data.port === undefined ? undefined : [data.port])
      if (!ports || (data.port !== undefined && data.ports) || ports.includes(config.sandboxRunnerPort)) return reply.code(400).send()
      const id = (await store.previewIdByName(session.id, data.name)) ?? previewId(config.authProxySecret ?? config.sessionSecret, session.id, data.name)
      await orchestrator.publishWorkspaceItem(run, "preview_published", { id, name: data.name, port: ports[0], ports })
      return reply.code(201).send({ id })
    }
    const bytes = Buffer.from(data.content, "base64")
    if (bytes.length > MAX_ARTIFACT_BYTES || bytes.toString("base64") !== data.content) {
      return reply.code(400).send()
    }
    const id = randomUUID()
    const artifact = ArtifactPublication.parse({ id, name: data.path.split("/").at(-1), path: data.path, size: bytes.length })
    const abort = new AbortController()
    reply.raw.once("close", () => abort.abort())
    const file = await store.attachments.open({
      sessionId: session.id, reference: `artifact:${id}`, size: bytes.length, signal: abort.signal,
      async read() { return Readable.from([bytes]) },
    })
    file.body.destroy()
    if (!await stillLive(session)) return reply.code(409).send()
    await orchestrator.publishWorkspaceItem(run, "artifact_published", artifact)
    // The link the agent hands to a reader who is not looking at the side panel, such as one in Slack.
    // It opens the session with this file's tab, and the session routes check who may open it.
    const url = `${stripTrailingSlashes(config.publicUrl)}/sessions/${encodeURIComponent(session.id)}#${new URLSearchParams({ panel: `artifact:${id}` })}`
    return reply.code(201).send({ id, url })
  })

  // send_file streams a JSON prefix, then the raw file bytes: no base64, and nothing buffered whole.
  void app.register(async routes => {
    routes.addContentTypeParser("application/vnd.moyai.media", (_, stream, done) => done(null, stream))
    routes.post<{ Params: { runId: string } }>("/api/internal/publications/:runId/media", async (request, reply) => {
      const length = Number(request.headers["x-moyai-upload-length"])
      const size = Number(request.headers["content-length"]) - length
      const body = request.body
      if (!(body instanceof Readable) || !Number.isSafeInteger(length) || length < 1 || length > MAX_SHARED_FILE_PREFIX_BYTES ||
          !Number.isSafeInteger(size) || size < 1) return reply.code(400).send()
      const prefix = await readPrefix(body, length)
      const metadata = SharedFileUpload.safeParse(prefix && (() => { try { return JSON.parse(prefix.toString()) } catch { return undefined } })())
      if (!metadata.success) return reply.code(400).send()
      const { writerEpoch, requestKey, filename, text } = metadata.data
      const live = await liveRun(request.params.runId, writerEpoch, request.headers.authorization)
      if (typeof live === "number") return reply.code(live).send()
      const { run, session } = live
      if (size > MAX_SHARED_VIDEO_BYTES) return reply.code(413).send()
      const mimeType = sharedMediaType(await peek(body, size))
      if (!mimeType) return reply.code(415).send()
      const { kind, extension, maxBytes } = sharedMediaInfo(mimeType)
      if (size > maxBytes) return reply.code(413).send()
      const abort = new AbortController()
      reply.raw.once("close", () => abort.abort())
      const { media, created, published } = await store.media.save({
        sessionId: session.id, requestKey: `${run.id}:${requestKey}`, name: `${randomUUID()}.${extension}`,
        mimeType, size, signal: abort.signal, read: async () => body,
      })
      // A retry also finishes a request whose earlier attempt saved the file but never showed it. The web chat shows
      // each file once, so the rare race of two retries writing the event is harmless.
      if (!published) {
        if (!await stillLive(session)) return reply.code(409).send()
        await orchestrator.publishWorkspaceItem(run, "shared_file", SharedFile.parse({ ...media, kind, filename, text }))
        await store.media.markPublished(session.id, media.name)
      }
      return reply.code(created ? 201 : 200).send({ name: media.name, kind })
    })
  })

  app.get<{ Params: { id: string; artifactId: string }; Querystring: { download?: string } }>(
    "/api/sessions/:id/artifacts/:artifactId", async (request, reply) => {
      const { id, artifactId } = request.params
      // The session routes' preHandler has already checked who may open this session.
      if (!getRequestUser(request, config)) return reply.code(404).send()
      if (!ArtifactPublication.shape.id.safeParse(artifactId).success) return reply.code(404).send()
      const data = ArtifactPublication.safeParse(await store.lastPublication(id, "artifact_published", artifactId))
      if (!data.success) return reply.code(404).send()
      const file = await store.attachments.readImport(id, `artifact:${artifactId}`)
      if (!file) return reply.code(404).send()
      const { name, size } = data.data
      const image = imageType(file.head)
      const attachment = request.query.download !== undefined || (!image && !TEXT_EXTENSIONS.test(name))
      return reply
        .type(attachment ? "application/octet-stream" : image ?? "text/plain; charset=utf-8")
        .header("content-disposition", `${attachment ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16))}`)
        .header("content-length", size)
        .header("cache-control", "private, no-store")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("cross-origin-resource-policy", "same-origin")
        .header("x-content-type-options", "nosniff")
        .send(file.body)
    },
  )
}
