import { createHash, randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import type { FastifyInstance } from "fastify"
import { ArtifactPath, ArtifactPublication, MAX_ARTIFACT_BYTES, PreviewName, PreviewPort, PreviewPublication, TEXT_EXTENSIONS } from "@moyai/shared"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { imageType } from "../image-type.js"
import { validPublicationAccess } from "../runtime/delegation-access.js"
import { getRequestUser } from "../auth/auth.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"

const maxEncodedBytes = 4 * Math.ceil(MAX_ARTIFACT_BYTES / 3)
const publication = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("artifact"), writerEpoch: z.number().int().positive(),
    path: ArtifactPath, content: z.string().min(4).max(maxEncodedBytes),
  }),
  z.object({ kind: z.literal("preview"), writerEpoch: z.number().int().positive(), name: PreviewName, port: PreviewPort }),
])

export function previewId(sessionId: string, name: string) {
  const raw = /^sess-([a-f0-9-]{36})$/.exec(sessionId)?.[1] ?? sessionId
  if (!z.string().uuid().safeParse(raw).success) return
  return raw.replaceAll("-", "") + "-" + createHash("sha256").update(name.toLowerCase()).digest("hex").slice(0, 16)
}

export async function publishedPreview(store: Store, sessionId: string, id: string) {
  if (!PreviewPublication.shape.id.safeParse(id).success) return
  const payload = await store.lastPublication(sessionId, "preview_published", id)
  const parsed = PreviewPublication.safeParse(payload)
  if (parsed.success) return parsed.data
}

export function registerPublications(app: FastifyInstance, config: AppConfig, store: Store, orchestrator: SessionOrchestrator) {
  app.post<{ Params: { runId: string } }>("/api/internal/publications/:runId", {
    bodyLimit: maxEncodedBytes + 2048,
  }, async (request, reply) => {
    const { runId } = request.params
    const data = publication.parse(request.body)
    if (!validPublicationAccess(config, runId, data.writerEpoch, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || run.status !== "running") return reply.code(403).send()
    const session = await store.getSession(run.sessionId)
    if (!session?.sandboxId || session.writerEpoch !== data.writerEpoch ||
        run.sandboxId !== session.sandboxId || run.writerEpoch !== data.writerEpoch) return reply.code(409).send()
    if (data.kind === "preview") {
      if (!config.previewDomain) return reply.code(404).send()
      if (data.port === config.sandboxRunnerPort) return reply.code(400).send()
      const id = previewId(session.id, data.name)
      if (!id) return reply.code(400).send()
      await orchestrator.publishWorkspaceItem(run, "preview_published", { id, name: data.name, port: data.port })
      return reply.code(201).send({ id })
    }
    const bytes = Buffer.from(data.content, "base64")
    if (!bytes.length || bytes.length > MAX_ARTIFACT_BYTES || bytes.toString("base64") !== data.content) {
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
    const current = await store.getSession(session.id)
    if (!current || current.sandboxId !== session.sandboxId || current.writerEpoch !== session.writerEpoch) return reply.code(409).send()
    await orchestrator.publishWorkspaceItem(run, "artifact_published", artifact)
    return reply.code(201).send({ id })
  })

  app.get<{ Params: { id: string; artifactId: string }; Querystring: { download?: string } }>(
    "/api/sessions/:id/artifacts/:artifactId", async (request, reply) => {
      const { id, artifactId } = request.params
      const user = getRequestUser(request, config)
      if (!user || (await store.getSession(id))?.userId !== user.id) return reply.code(404).send()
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
