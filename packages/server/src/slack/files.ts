import { extname } from "node:path"
import { Readable } from "node:stream"
import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import type { FastifyInstance, FastifyReply } from "fastify"
import { SlackDownload, SlackUpload } from "@moyai/shared"
import { WorkspaceError } from "../workspace/messages.js"
import type { SlackToolAccess, SlackTools } from "./access.js"

const denied = () => new WorkspaceError("File unavailable in this conversation.", 403)

const fileOrigin = "https://files.slack.com"
const downloadOrigins = new Set([
  fileOrigin, "https://files-edge.slack.com", "https://files-origin.slack.com",
  "https://downloads.slack-edge.com", "https://slack-files.com",
])

// Accept the initial URL only from Slack's file API, never a tool caller.
function slackUrl(value: string | undefined, prefix: "/files-pri/" | "/upload/") {
  if (!value) throw denied()
  const url = new URL(value)
  if (url.origin !== fileOrigin || url.username || url.password ||
      !url.pathname.startsWith(prefix)) throw denied()
  return url
}

// Validate each hop before requesting it. Signed delivery URLs need no
// credentials. Once dropped, the token stays off for the rest of the chain.
async function fetchDownload(url: URL, token: string, signal: AbortSignal) {
  let headers: RequestInit["headers"] = { authorization: "Bearer " + token }
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, { redirect: "manual", signal, headers })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel()
    const location = response.headers.get("location")
    // Apply Fetch's redirect limit even though we follow each hop manually.
    if (!location || redirects >= 20 || !URL.canParse(location, url.href)) throw denied()
    url = new URL(location, url)
    if (url.protocol !== "https:" || !downloadOrigins.has(url.origin) || url.username || url.password) throw denied()
    if (url.origin !== fileOrigin || !url.pathname.startsWith("/files-pri/")) headers = undefined
  }
}

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof WebAPIRateLimitedError) return reply.code(429).send()
  if (error instanceof WebAPIPlatformError && error.data.error === "missing_scope") return reply.code(424).send()
  return reply.code(error instanceof WorkspaceError ? error.statusCode : 502).send()
}

function cancellation(reply: FastifyReply) {
  const controller = new AbortController()
  reply.raw.once("close", () => controller.abort())
  return controller.signal
}

async function download(access: SlackToolAccess, input: unknown, reply: FastifyReply) {
  const request = SlackDownload.safeParse(input)
  if (!request.success) return reply.code(400).send()
  const { fileId, ...target } = request.data
  const { bot, channel, threadTs } = await access.resolve(target, "read")
  const result = await bot.files.info({ file: fileId })
  const file = result.file
  if (!result.ok || file?.id !== fileId || file.is_external || file.mode === "external" || file.filetype === "remote" ||
      !bot.token || typeof file.size !== "number" || file.size < 0) throw denied()
  const shares = [...(file.shares?.public?.[channel] ?? []), ...(file.shares?.private?.[channel] ?? [])]
  if (!shares.some(share => !threadTs || (share.thread_ts ?? share.ts) === threadTs)) throw denied()
  const url = slackUrl(file.url_private_download ?? file.url_private, "/files-pri/")
  const response = await fetchDownload(url, bot.token, cancellation(reply))
  try {
    if (!response.ok || !response.body ||
        (response.headers.has("content-length") && Number(response.headers.get("content-length")) !== file.size) ||
        (response.headers.get("content-type")?.startsWith("text/html") && file.mimetype !== "text/html")) throw denied()
    await access.resolve(target, "read")
    const extension = extname(file.name ?? "")
    if (/^\.[a-z0-9]+$/i.test(extension)) reply.header("x-moyai-extension", extension)
    return reply.type("application/octet-stream").header("content-length", file.size).send(Readable.fromWeb(response.body))
  } catch (error) {
    await response.body?.cancel()
    throw error
  }
}

// Read only the JSON prefix. Leave the file, including the remainder of a
// chunk spanning both parts, in the stream for Slack.
async function readMetadata(stream: Readable, length: number) {
  const metadata = Buffer.alloc(length)
  let offset = 0
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    const count = chunk.copy(metadata, offset)
    offset += count
    if (offset !== length) continue
    if (count < chunk.length) stream.unshift(chunk.subarray(count))
    break
  }
  try { return SlackUpload.parse(JSON.parse(metadata.toString())) }
  catch { throw new WorkspaceError("Invalid upload.") }
}

async function upload(
  access: SlackToolAccess, length: number, size: number, stream: Readable, signal: AbortSignal,
) {
  const input = await readMetadata(stream, length)
  const { filename, requestId, text, ...target } = input
  const { bot, channel, threadTs } = await access.resolve(target)
  return access.once("file:" + requestId, { channel, threadTs, filename, size, text }, async () => {
    const ticket = await bot.files.getUploadURLExternal({ filename, length: size })
    if (!ticket.ok || !ticket.file_id) throw new Error("Slack did not accept the upload.")
    const url = slackUrl(ticket.upload_url, "/upload/")
    const init = {
      method: "POST", redirect: "error", duplex: "half", signal,
      headers: { "content-type": "application/octet-stream", "content-length": String(size) },
      body: stream,
    } as const
    const response = await fetch(url, init)
    await response.body?.cancel()
    if (!response.ok) throw new Error("Upload failed.")

    // The staging upload is private until completeUploadExternal. Recheck
    // membership, the current run, and the installation before publishing.
    const current = await access.resolve({ channel, threadTs })
    signal.throwIfAborted()
    const completed = await current.bot.files.completeUploadExternal({
      files: [{ id: ticket.file_id, title: filename }], channel_id: channel,
      ...(threadTs && { thread_ts: threadTs }),
      initial_comment: current.sessionLink ? [text, current.sessionLink].filter(Boolean).join(" ") : text,
    })
    if (!completed.ok || !completed.files?.some(file => file.id === ticket.file_id)) {
      throw new Error("Slack did not confirm delivery.")
    }
    return { channel, fileId: ticket.file_id }
  })
}

export function registerSlackFiles(app: FastifyInstance, tools: Pick<SlackTools, "access">) {
  void app.register(async routes => {
    routes.addContentTypeParser("application/vnd.moyai.slack-file", (_, stream, done) => done(null, stream))
    routes.post("/api/internal/slack/download", async (request, reply) => {
      reply.header("cache-control", "private, no-store")
      try {
        const access = await tools.access(request.headers.authorization)
        if (!access) throw denied()
        return await download(access, request.body, reply)
      } catch (error) { return fail(reply, error) }
    })
    routes.post("/api/internal/slack/upload", async (request, reply) => {
      reply.header("cache-control", "private, no-store")
      const length = Number(request.headers["x-moyai-upload-length"])
      const size = Number(request.headers["content-length"]) - length
      if (!(request.body instanceof Readable) || !Number.isSafeInteger(length) || length < 1 ||
          length > request.routeOptions.bodyLimit || !Number.isSafeInteger(size) || size < 0) return reply.code(400).send()
      const signal = cancellation(reply)
      try {
        const access = await tools.access(request.headers.authorization)
        if (!access) throw denied()
        return await upload(access, length, size, request.body, signal)
      } catch (error) { return fail(reply, error) }
    })
  })
}
