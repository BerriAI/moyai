import { imageType } from "../image-type.js"
import { extname } from "node:path"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { trace } from "@opentelemetry/api"
import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from "@slack/web-api"
import type { FastifyInstance, FastifyReply } from "fastify"
import { z } from "zod"
import { SlackAvatar, SlackDownload, SlackUpload, type SlackUploadInvalid, type Upload } from "@moyai/shared"
import type { AttachmentStore } from "../db/attachments.js"
import { DeliveryConflict } from "../agentchat/delivery.js"
import { definitelyRejected, DeliveryError, digestOf, UnpublishedDeliveryError } from "./delivery.js"
import { SlackAccessDenied, SlackUploadBadRequest } from "./denial.js"
import { WorkspaceError } from "../workspace/messages.js"
import type { SlackToolAccess, SlackTools } from "./access.js"
import type { SlackTarget } from "./workspace.js"

const denied = () => new WorkspaceError("File unavailable in this conversation.", 403)

class SlackUploadError extends UnpublishedDeliveryError {
  constructor(readonly reason: "transfer_timeout" | "transfer_failed" | "permission_check_failed") {
    super("Slack file was not shared.", reason === "transfer_timeout" ? 504 : 502)
  }
}

const fileOrigin = "https://files.slack.com"
const downloadOrigins = new Set([
  fileOrigin, "https://files-edge.slack.com", "https://files-origin.slack.com",
  "https://downloads.slack-edge.com", "https://slack-files.com",
])

// Accept the initial URL only from Slack's file API, never a tool caller.
function slackUrl(value: string | undefined, prefix: "/files-pri/" | "/upload/") {
  const rejected = () => prefix === "/upload/"
    ? new SlackAccessDenied("upload_url_rejected", "Slack returned an unusable upload URL.")
    : denied()
  if (!value) throw rejected()
  const url = new URL(value)
  if (url.origin !== fileOrigin || url.username || url.password ||
      !url.pathname.startsWith(prefix)) throw rejected()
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
  if (error instanceof SlackUploadError) reply.header("x-moyai-slack-upload-error", error.reason)
  if (error instanceof WorkspaceError) return reply.code(error.statusCode).send()
  trace.getActiveSpan()?.setAttribute("moyai.slack.file_failure", failureCause(error))
  return reply.code(502).send()
}

// An error these routes do not recognise becomes a bare 502. Name it on the
// span by class and error code only: the message can carry a URL or a host.
function failureCause(error: unknown) {
  if (!(error instanceof Error)) return "unknown"
  const name = /^\w{1,64}$/.test(error.name) ? error.name : "Error"
  const code = [error, error.cause]
    .map(source => (source as { code?: unknown } | undefined)?.code)
    .find((code): code is string => typeof code === "string" && /^\w{1,64}$/.test(code))
  return code ? name + ":" + code : name
}

function badUpload(reply: FastifyReply, reason: z.infer<typeof SlackUploadInvalid>) {
  trace.getActiveSpan()?.setAttribute("moyai.slack.upload_invalid", reason)
  return reply.code(400).send({ reason })
}

function cancellation(reply: FastifyReply) {
  const controller = new AbortController()
  reply.raw.once("close", () => controller.abort())
  return controller.signal
}

type Conversation = Pick<Awaited<ReturnType<SlackToolAccess["resolve"]>>, "bot" | "channel" | "threadTs">
type Source = {
  sessionId: string
  installation: string
  attachments: AttachmentStore
  resolve(): Promise<Conversation>
}

const attachment = z.object({
  fileId: SlackDownload.shape.fileId,
  messageId: z.string().regex(/^\d{1,11}\.\d+$/),
}).strict()

async function download(access: SlackToolAccess, input: unknown, reply: FastifyReply) {
  const request = SlackDownload.safeParse(input)
  if (!request.success) return reply.code(400).send()
  const { fileId, ...target } = request.data
  return serveFile(reply, fileId, () => access.resolve(target, "read"))
}

// The automatic path and the explicit history tool share the same checks on
// the file, its Slack share and every redirect. Only session inputs persist.
async function serveFile(
  reply: FastifyReply, fileId: string, resolve: Source["resolve"], input?: Source & { messageId: string },
) {
  const { bot, channel, threadTs } = await resolve()
  const result = await bot.files.info({ file: fileId })
  const file = result.file
  if (!result.ok || file?.id !== fileId || file.is_external || file.mode === "external" || file.filetype === "remote" ||
      !bot.token || typeof file.size !== "number" || file.size < 0) throw denied()
  const shares = [...(file.shares?.public?.[channel] ?? []), ...(file.shares?.private?.[channel] ?? [])]
  if (!shares.some(share => (!input || share.ts === input.messageId) &&
      (!threadTs || (share.thread_ts ?? share.ts) === threadTs))) throw denied()
  const url = slackUrl(file.url_private_download ?? file.url_private, "/files-pri/")
  const signal = cancellation(reply)
  const token = bot.token
  const size = file.size
  const read = async () => {
    const response = await fetchDownload(url, token, signal)
    if (!response.ok || !response.body ||
        (response.headers.has("content-length") && Number(response.headers.get("content-length")) !== size) ||
        (response.headers.get("content-type")?.startsWith("text/html") && file.mimetype !== "text/html")) {
      await response.body?.cancel()
      throw denied()
    }
    return Readable.fromWeb(response.body)
  }
  const saved = input && await input.attachments.open({
    sessionId: input.sessionId, size, signal, read,
    reference: digestOf(["slack", input.installation, channel, threadTs, input.messageId, fileId]),
  })
  const body = saved?.body ?? await read()
  try {
    const current = await resolve()
    if (current.channel !== channel || current.threadTs !== threadTs) throw denied()
    signal.throwIfAborted()
    const extension = extname(file.name ?? "")
    if (/^\.[a-z0-9]+$/i.test(extension)) reply.header("x-moyai-extension", extension)
    const image = saved && imageType(saved.head)
    return reply.type(image ?? "application/octet-stream")
      .header("content-disposition", image ? "inline" : "attachment")
      .header("content-length", size).send(body)
  } catch (error) {
    body.destroy()
    throw error
  }
}

export const avatarOrigins = new Set([
  "https://avatars.slack-edge.com", "https://a.slack-edge.com", "https://secure.gravatar.com",
])
const avatarLimit = 16 * 1024 * 1024

// Profile pictures live on public CDN hosts. Validate the users.info URL and
// every redirect against that allowlist, and never send bot credentials.
async function fetchAvatar(url: URL, signal: AbortSignal) {
  for (let redirects = 0; ; redirects++) {
    if (url.protocol !== "https:" || !avatarOrigins.has(url.origin) || url.username || url.password) throw denied()
    const response = await fetch(url, { redirect: "manual", signal })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel()
    const location = response.headers.get("location")
    if (!location || redirects >= 20 || !URL.canParse(location, url.href)) throw denied()
    url = new URL(location, url)
  }
}

async function avatar(access: SlackToolAccess, input: unknown, reply: FastifyReply) {
  const request = SlackAvatar.safeParse(input)
  if (!request.success) return reply.code(400).send()
  // Linked web chats can look up a profile without a channel. Keep the
  // membership check for turns that do have a Slack conversation.
  const authorize = () => access.origin ? access.resolve({}, "read") : access.clients()
  await authorize()
  // A bot-only channel resolves to the bot's own app, which cannot read user
  // profiles, so the lookup itself always runs on the workspace app.
  const { bot } = await access.clients()
  const result = await bot.users.info({ user: request.data.user }).catch(error => {
    if (error instanceof WebAPIPlatformError && error.data.error === "user_not_found") {
      throw new WorkspaceError("Unknown Slack user.", 404)
    }
    throw error
  })
  const user = result.ok ? result.user : undefined
  if (!user || user.id !== request.data.user) throw denied()
  const profile = user.profile
  const source = profile?.image_original ?? profile?.image_1024 ?? profile?.image_512 ?? profile?.image_192
  if (typeof source !== "string" || !URL.canParse(source)) throw denied()
  const disconnected = cancellation(reply)
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(15_000)])
  const response = await fetchAvatar(new URL(source), signal)
  if (!response.ok || !response.body ||
      (response.headers.has("content-length") && Number(response.headers.get("content-length")) > avatarLimit)) {
    await response.body?.cancel()
    throw denied()
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of Readable.fromWeb(response.body, { signal })) {
    size += (chunk as Buffer).length
    if (size > avatarLimit) throw denied()
    chunks.push(chunk as Buffer)
  }
  signal.throwIfAborted()
  const image = Buffer.concat(chunks)
  const type = imageType(image)
  if (!type) throw denied()
  await authorize()
  disconnected.throwIfAborted()
  return reply.type(type).header("content-disposition", "inline")
    .header("x-moyai-extension", "." + (type === "image/jpeg" ? "jpg" : type.slice("image/".length)))
    .header("content-length", image.length).send(image)
}

export async function serveAttachment(reply: FastifyReply, input: unknown, authorize: () => Promise<Source>) {
  reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff")
    .header("cross-origin-resource-policy", "same-origin").header("content-security-policy", "default-src 'none'; sandbox")
  const request = attachment.safeParse(input)
  if (!request.success) return reply.code(400).send()
  try {
    const source = await authorize()
    return await serveFile(reply, request.data.fileId, source.resolve, { ...source, messageId: request.data.messageId })
  } catch (error) { return fail(reply, error) }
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
  catch { throw new SlackUploadBadRequest("invalid_metadata", "Invalid upload.") }
}

export function filePublisher(bot: WebClient, signal: AbortSignal) {
  return new WebClient(bot.token, {
    retryConfig: { retries: 0 }, rejectRateLimitedCalls: true,
    fetch: (url, init) => fetch(url, { ...init, signal }),
  })
}

async function confirmFileShare(bot: WebClient, fileId: string, channel: string, threadTs: string | undefined, signal: AbortSignal) {
  const unconfirmed = () => new WorkspaceError("Slack file share unconfirmed.", 409)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const client = filePublisher(bot, deadline)
  for (const wait of [0, 250, 500, 1_000, 1_000, 1_500, 2_000]) {
    if (wait) await delay(wait, undefined, { signal: deadline }).catch(() => { throw unconfirmed() })
    const result = await client.files.info({ file: fileId }).catch(error => {
      if (error instanceof WebAPIPlatformError) {
        if (error.data.error === "missing_scope") throw error
        if (error.data.error === "file_not_found") return undefined
      }
      throw unconfirmed()
    })
    const file = result?.file
    const shares = file?.shares
    const matches = [...(shares?.public?.[channel] ?? []), ...(shares?.private?.[channel] ?? [])]
    if (result?.ok && file?.id === fileId && matches.some(share =>
      share.ts && (threadTs ? share.thread_ts === threadTs : !share.thread_ts || share.thread_ts === share.ts)
    )) return
  }
  throw unconfirmed()
}

// Sends the bytes to a private staging upload. Nothing is visible until completeUploadExternal.
async function transfer(uploadUrl: string | undefined, size: number, body: Readable, signal: AbortSignal) {
  const url = slackUrl(uploadUrl, "/upload/")
  const init = {
    method: "POST", redirect: "error", duplex: "half", signal,
    headers: { "content-type": "application/octet-stream", "content-length": String(size) },
    // The tool upload has already read its metadata from this stream. Give fetch a
    // fresh iterator over the remaining file bytes without buffering the upload.
    body: body.iterator(),
  } as const
  let response: Response
  try {
    response = await fetch(url, init)
    await response.body?.cancel()
  } catch (error) {
    const cause = error instanceof TypeError ? error.cause : undefined
    const timedOut = cause instanceof Error && "code" in cause && cause.code === "UND_ERR_CONNECT_TIMEOUT"
    throw new SlackUploadError(timedOut ? "transfer_timeout" : "transfer_failed")
  }
  if (!response.ok) throw new SlackUploadError("transfer_failed")
}

// Posts the files of one web message as a single Slack message. `check` runs once they
// are staged, because the thread's audience can change during a long transfer.
export async function postWebFiles(
  bot: WebClient, { channel, threadTs }: SlackTarget, uploads: Upload[], comment: string | undefined,
  read: (id: string) => ReturnType<AttachmentStore["read"]>, check: () => Promise<void>,
) {
  const signal = AbortSignal.timeout(5 * 60_000)
  const files: { id: string; title: string }[] = []
  for (const { id, name, size } of uploads) {
    const ticket = await bot.files.getUploadURLExternal({ filename: name, length: size })
    const file = await read(id)
    if (!file || !ticket.file_id) throw new SlackUploadError("transfer_failed")
    await transfer(ticket.upload_url, size, file.body, signal)
    files.push({ id: ticket.file_id, title: name })
  }
  await check()
  await filePublisher(bot, signal).files.completeUploadExternal({
    files: files as [typeof files[number], ...typeof files], channel_id: channel,
    ...(threadTs && { thread_ts: threadTs }), ...(comment && { initial_comment: comment }),
  })
  return { channel, fileId: files[0].id }
}

async function upload(
  access: SlackToolAccess, length: number, size: number, stream: Readable, signal: AbortSignal,
) {
  const input = await readMetadata(stream, length)
  const { filename, requestId, text: caption, ...target } = input
  const text = caption && access.withoutBroadcasts(caption)
  const resolved = await access.fileTarget(target)
  const { channel, threadTs, check } = resolved
  let { publisher } = resolved
  const span = trace.getActiveSpan()
  span?.setAttributes({ "moyai.session_id": access.sessionId, "moyai.run_id": access.runId })
  const receipt = await access.once("file:" + requestId, { channel, threadTs, filename, size, text }, async () => {
    span?.setAttribute("moyai.slack.upload_stage", "ticket")
    const requestTicket = () => publisher.client.files.getUploadURLExternal({ filename, length: size })
    // A bot added before file sharing lacks the new scopes even though our
    // flags said otherwise. Moyai manages its app: record the stale flag,
    // repair with the owner's stored authorization, and retry. The second pass
    // covers a token that rotated (without gaining scopes) before the repair,
    // which skips the stale-flag record on the first pass. Every other error
    // keeps its own handling (rate limits, transfer faults).
    let ticket!: Awaited<ReturnType<typeof requestTicket>>
    for (let repairs = 0; ; repairs++) {
      try {
        ticket = await requestTicket()
        if (repairs) span?.setAttribute("moyai.slack.file_repair", "repaired")
        break
      } catch (error) {
        if (!publisher.managed || !(error instanceof WebAPIPlatformError) || error.data.error !== "missing_scope") throw error
        span?.setAttribute("moyai.slack.file_repair", "started")
        if (repairs >= 2 || !await access.repairFilePublisher(publisher.client.token)) {
          span?.setAttribute("moyai.slack.file_repair", "failed")
          throw new SlackAccessDenied("bot_update_required", "Update this bot in Slack before sharing files.")
        }
        ({ publisher } = await access.fileTarget(target))
      }
    }
    if (!ticket.ok || !ticket.file_id) throw new Error("Slack did not accept the upload.")
    span?.setAttribute("moyai.slack.upload_stage", "transfer")
    await transfer(ticket.upload_url, size, stream, signal)

    // The staging upload is private until completeUploadExternal. Recheck
    // membership, the current run, and the installation before publishing.
    span?.setAttribute("moyai.slack.upload_stage", "permission_recheck")
    const recheck = async () => {
      const current = await access.fileTarget(target)
      await current.check()
      return current
    }
    const current = await recheck().catch(error => {
      if (definitelyRejected(error)) throw error
      throw new SlackUploadError("permission_check_failed")
    })
    await access.checkThread(current, current.publisher.managed)
    signal.throwIfAborted()
    // Completion waits for Slack to process the file. Use the upload's
    // cancellation signal instead of the short metadata request timeout.
    span?.setAttribute("moyai.slack.upload_stage", "complete")
    const client = filePublisher(current.publisher.client, signal)
    try {
      await client.files.completeUploadExternal({
        files: [{ id: ticket.file_id, title: filename }], channel_id: channel,
        ...(threadTs && { thread_ts: threadTs }),
        initial_comment: current.sessionLink ? [text, current.sessionLink].filter(Boolean).join(" ") : text,
      })
    } catch (error) {
      if (definitelyRejected(error)) throw error
      // A lost response can still mean Slack posted the file. Keep its ID
      // so recovery can check the share without uploading another copy.
      span?.setAttribute("moyai.slack.completion_uncertain", true)
    }
    return { channel, fileId: ticket.file_id }
  }, check, publisher.managed)

  // A file ID proves staging only. Verify the actual destination on every
  // attempt, including replays while Slack is still processing the upload.
  span?.setAttribute("moyai.slack.upload_stage", "verify")
  if (!receipt.fileId) throw new WorkspaceError("Slack file share unconfirmed.", 409)
  await confirmFileShare(publisher.client, receipt.fileId, channel, threadTs, signal)
  span?.setAttribute("moyai.slack.upload_stage", "confirmed")
  return receipt
}

export function registerSlackFiles(app: FastifyInstance, tools: Pick<SlackTools, "access">) {
  void app.register(async routes => {
    routes.addContentTypeParser("application/vnd.moyai.slack-file", (_, stream, done) => done(null, stream))
    routes.post("/api/internal/slack/attachments", (request, reply) =>
      serveAttachment(reply, request.body, async () => {
        const access = await tools.access(request.headers.authorization)
        if (!access?.fromSlack || !access.origin || access.wake) throw denied()
        return {
          sessionId: access.sessionId, installation: access.binding.installation, attachments: access.attachments,
          resolve: () => access.resolve({}, "read"),
        }
      }))
    routes.post("/api/internal/slack/download", async (request, reply) => {
      reply.header("cache-control", "private, no-store")
      try {
        const access = await tools.access(request.headers.authorization)
        if (!access || access.wake) throw denied()
        return await download(access, request.body, reply)
      } catch (error) { return fail(reply, error) }
    })
    routes.post("/api/internal/slack/avatar", async (request, reply) => {
      reply.header("cache-control", "private, no-store")
      try {
        const access = await tools.access(request.headers.authorization)
        if (!access || access.wake) throw denied()
        return await avatar(access, request.body, reply)
      } catch (error) { return fail(reply, error) }
    })
    routes.post("/api/internal/slack/upload", {
      errorHandler(error, _request, reply) {
        reply.header("connection", "close")
        if (error.statusCode === 400) return badUpload(reply, "invalid_framing")
        throw error
      },
    }, async (request, reply) => {
      reply.header("cache-control", "private, no-store")
      try {
        const length = Number(request.headers["x-moyai-upload-length"])
        const size = Number(request.headers["content-length"]) - length
        if (!(request.body instanceof Readable) || !Number.isSafeInteger(length) || length < 1 ||
            length > request.routeOptions.bodyLimit || !Number.isSafeInteger(size) || size < 0) {
          throw new SlackUploadBadRequest("invalid_framing", "Invalid upload framing.")
        }
        const signal = cancellation(reply)
        const access = await tools.access(request.headers.authorization)
        // An automatic wake may share files too: fileTarget keeps it in the originating thread.
        if (!access) throw new SlackAccessDenied("invalid_grant", "File unavailable in this conversation.")
        return await upload(access, length, size, request.body, signal)
      } catch (error) {
        reply.header("connection", "close")
        if (error instanceof WorkspaceError && error.statusCode === 400) {
          const reason = error instanceof SlackUploadBadRequest ? error.reason
            : error instanceof DeliveryConflict ? "request_id_conflict"
            : error instanceof DeliveryError ? "slack_rejected" : undefined
          if (reason) return badUpload(reply, reason)
        }
        if (error instanceof WorkspaceError && error.statusCode === 403) {
          const reason = error instanceof SlackAccessDenied ? error.reason : "access_denied"
          trace.getActiveSpan()?.setAttribute("moyai.slack.upload_denial", reason)
          return reply.code(403).send({ reason })
        }
        return fail(reply, error)
      }
    })
  })
}
