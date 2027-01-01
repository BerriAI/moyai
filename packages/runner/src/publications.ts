import type { FileHandle } from "node:fs/promises"
import { basename, isAbsolute, relative, resolve, sep } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  ArtifactPath, MAX_ARTIFACT_BYTES, MAX_SHARED_FILE_PREFIX_BYTES, MEDIA_SNIFF_BYTES, PreviewName, PreviewPort, PreviewPorts, SharedFile, SharedFileUpload,
  sharedMediaInfo, sharedMediaType, type RunnerTurnRequest, type SharedMediaKind,
} from "@moyai/shared"
import { z } from "zod"
import { attachmentErrorMessage, capturePathHint, openAttachment, workspacePathHint, type ReadCapture } from "./attachments.js"
import { configuredServer } from "./relay.js"
import { failedTool, type PublicationErrorClass } from "./tool-errors.js"
import { registerTurnMcp } from "./turn-mcp.js"

export const publicationsPath = "/publications/mcp"

const result = (text: string) => ({ content: [{ type: "text" as const, text }], isError: false })

// Splits what the caller can fix (validation), what the grant refused (auth)
// and what Moyai chat did not store (delivery), per publish HTTP status.
function publishFailure(status: number | "network"): { errorClass: PublicationErrorClass; message: string } {
  if (status === 401 || status === 403) {
    return { errorClass: "publication.auth_failed", message: "Moyai chat refused this turn's publication grant. Start a fresh turn and try again." }
  }
  if (status !== "network" && status < 500 && status !== 409) {
    return { errorClass: "publication.rejected", message: "Moyai did not accept this publication. Check the path and caption before retrying." }
  }
  return { errorClass: "publication.delivery_unconfirmed", message: "Delivery to the Moyai chat is unconfirmed. Check the chat before retrying." }
}

export type ShareMediaFailureReason =
  | "unreadable" | "unsupported_type" | "too_large" | "invalid_metadata" | "delivery_unconfirmed" | "transfer_failed" | "auth_failed"
export type ShareMediaResult = { ok: true; kind: SharedMediaKind } | { ok: false; message: string; reason?: ShareMediaFailureReason }
export type ShareMedia = (path: string, requestKey: string, text: string | undefined, signal: AbortSignal) => Promise<ShareMediaResult>

// People in Slack see none of this, so the agent must not tell them a file is there.
const webChatOnly = "It was not posted to Slack or any other chat app, so do not tell people there that it is attached."
// An attached file sits in a side panel the reader may never open, and a reader in Slack cannot see it at all.
// The link is the one thing the agent can put in a reply that reaches both.
export const attachedInWebChat = (url: string | undefined, slackFiles: boolean) => [
  url ? `Attached in the Moyai web chat only. Link: ${url}` : "Attached in the Moyai web chat only, in this session's side panel.",
  "It was not posted to Slack or any other chat app.",
  url ? "Include this link in your reply wherever you mention the file, so the reader can open it." : "Say where it is when you mention the file.",
  slackFiles
    ? "If the person you are answering reads in Slack, also upload the file there with send_file."
    : `If the person you are answering reads in Slack, the file did not reach them and no Slack file tool is available on this turn, so ${url ? "the link is how they open it" : "tell them to open this session in the Moyai web app"}.`,
  url ? "Never say a file is attached without the link or a send_file result that confirms it was posted." : "Never tell them it is attached there.",
].join(" ")
export const shownInWebChat = (kind: SharedMediaKind) =>
  `Shown inline in the Moyai web chat only, as ${kind === "video" ? "a video" : "an image"}. ${webChatOnly}`

const mediaFormats = "PNG, JPEG, GIF or WebP up to 10 MiB, or MP4 or WebM up to 50 MiB"

// The JSON prefix travels in the body, independent of header limits. The
// iterator owns the file stream and tears it down on an early HTTP response.
async function* mediaBody(metadata: Buffer, handle: FileHandle) {
  yield metadata
  yield* handle.createReadStream({ start: 0, autoClose: false })
}

export function registerPublications(app: FastifyInstance, workspace: string, capture?: ReadCapture) {
  const mcp = registerTurnMcp(app, publicationsPath)
  let current: { endpoint: string; token: string; writerEpoch: number } | undefined

  // Show a workspace image or video, or a saved desktop capture, inline in the web chat. Slack's send_file uses this
  // too, so a Slack-linked session shows the same media in both places.
  const shareMedia: ShareMedia = async (path, requestKey, text, signal) => {
    const grant = current
    if (!grant) return { ok: false, message: "Moyai chat is unavailable for this turn.", reason: "transfer_failed" }
    let file
    try { file = await openAttachment(workspace, path, capture) } catch (err) {
      return { ok: false, message: attachmentErrorMessage(err), reason: "unreadable" }
    }
    const { handle, size } = file
    try {
      const head = Buffer.alloc(Math.min(size, MEDIA_SNIFF_BYTES))
      await handle.read(head, 0, head.length, 0)
      const type = sharedMediaType(head)
      if (!type) return { ok: false, message: `Only images and videos show inline: ${mediaFormats}. Use attach_file for other files.`, reason: "unsupported_type" }
      const { kind, maxBytes } = sharedMediaInfo(type)
      if (size > maxBytes) return { ok: false, message: `This file is too large to show inline: ${mediaFormats}.`, reason: "too_large" }
      const filename = SharedFile.shape.filename.safeParse(basename(path)).data ?? `file.${sharedMediaInfo(type).extension}`
      const parsed = SharedFileUpload.safeParse({ writerEpoch: grant.writerEpoch, requestKey, filename, text })
      if (!parsed.success) return { ok: false, message: "Shorten the caption and try again.", reason: "invalid_metadata" }
      const metadata = Buffer.from(JSON.stringify(parsed.data))
      if (metadata.length > MAX_SHARED_FILE_PREFIX_BYTES) return { ok: false, message: "Shorten the caption and try again.", reason: "invalid_metadata" }
      const body = mediaBody(metadata, handle)
      try {
        const response = await fetch(grant.endpoint + "/media", {
          method: "POST", redirect: "error", duplex: "half", body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
          headers: {
            authorization: `Bearer ${grant.token}`, "content-type": "application/vnd.moyai.media",
            "content-length": String(metadata.length + size), "x-moyai-upload-length": String(metadata.length),
          },
        } as RequestInit)
        await response.body?.cancel()
        if (response.ok) return { ok: true, kind }
        if (response.status === 413) return { ok: false, message: `This file is too large to show inline: ${mediaFormats}.`, reason: "too_large" }
        if (response.status === 415) return { ok: false, message: `Only images and videos show inline: ${mediaFormats}.`, reason: "unsupported_type" }
        if (response.status === 401 || response.status === 403) return { ok: false, message: publishFailure(response.status).message, reason: "auth_failed" }
        if (response.status < 500 && response.status !== 409) return { ok: false, message: "Moyai did not accept this file. No file was shown.", reason: "transfer_failed" }
        return { ok: false, message: "Moyai did not accept this file. Check the chat before retrying.", reason: "delivery_unconfirmed" }
      } finally { await body.return(undefined).catch(() => {}) }
    } catch {
      return { ok: false, message: "Delivery to the Moyai chat is unconfirmed. Check the chat before retrying.", reason: "delivery_unconfirmed" }
    } finally { await handle.close() }
  }

  return {
    shareMedia,
    begin(turn: RunnerTurnRequest, abort: AbortSignal, options: { slackFiles?: boolean } = {}) {
      const grant = turn.publication
      const base = configuredServer()
      if (!grant || !base) return
      const endpoint = base + "/api/internal/publications/" + encodeURIComponent(turn.runId)
      current = { endpoint, token: grant.token, writerEpoch: turn.writerEpoch }
      abort.addEventListener("abort", () => { if (current?.endpoint === endpoint) current = undefined }, { once: true })
      return mcp.begin(abort, signal => {
        const server = new McpServer({ name: "publications", version: "1.0.0" })
        const publish = async (data: object, toolSignal: AbortSignal, onPublished?: (body: unknown) => void): Promise<number | "network"> => {
          try {
            const response = await fetch(endpoint, {
              method: "POST", redirect: "error", signal: AbortSignal.any([signal, toolSignal, AbortSignal.timeout(15000)]),
              headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
              body: JSON.stringify({ ...data, writerEpoch: turn.writerEpoch }),
            })
            // The file is stored once the status says so. A body that cannot be read only costs the link.
            if (response.ok && onPublished) onPublished(await response.json().catch(() => undefined))
            else await response.body?.cancel()
            return response.status
          } catch { return "network" }
        }
        server.registerTool("attach_file", {
          description: "Attach a copy of a text, code or document file from the workspace to the Moyai web chat side panel so the user can open it there. It never posts to Slack. The result gives a link to the attached file: include it in your reply wherever you mention the file, and never say a file is attached without it. To show an image or video inline in the chat, use send_file instead. Never attach secrets. Files must be at most 2 MiB.",
          inputSchema: { path: z.string().min(1).max(4096).describe(workspacePathHint) },
        }, async ({ path }, extra) => {
          const inWorkspace = relative(workspace, resolve(workspace, path))
          let local: string
          try {
            local = ArtifactPath.parse(inWorkspace)
          } catch {
            if (!isAbsolute(inWorkspace) && inWorkspace.split(sep)[0] !== "..") {
              return failedTool("publication.invalid_path", "Choose a file inside the workspace.")
            }
            // A saved desktop capture is the usual path from outside the workspace. Name the tool that takes it.
            return failedTool("publication.invalid_path", `attach_file only takes a file inside the workspace (${workspace}). ` +
              "For a desktop capture saved in this sandbox, call send_file with its path. Copy any other file into the workspace first, then attach the copy.")
          }
          let file
          try {
            file = await openAttachment(workspace, path)
          } catch (err) { return failedTool("publication.unreadable", attachmentErrorMessage(err)) }
          const { handle, size } = file
          let bytes: Buffer
          try {
            if (size > MAX_ARTIFACT_BYTES) return failedTool("publication.too_large", "Choose a workspace file up to 2 MiB.")
            bytes = Buffer.alloc(size + 1)
            if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== size) {
              return failedTool("publication.file_changed", "The file changed while it was being read. Try again.")
            }
          } catch { return failedTool("publication.unreadable", "Could not read the workspace file.")
          } finally { await handle.close() }
          let url: string | undefined
          const status = await publish({ kind: "artifact", path: local, content: bytes.subarray(0, size).toString("base64") }, extra.signal, body => {
            url = z.object({ url: z.string().url().regex(/^https?:\/\//).max(2048) }).safeParse(body).data?.url
          })
          if (typeof status === "number" && status >= 200 && status < 300) return result(attachedInWebChat(url, Boolean(options.slackFiles)))
          const { errorClass, message } = publishFailure(status)
          return failedTool(errorClass, message)
        })
        // In a Slack-linked turn, Slack's send_file already shows media in both places. One tool name per job.
        if (!options.slackFiles) server.registerTool("send_file", {
          description: `Show an image or video inline in the Moyai web chat, such as a generated image, a chart, a rendered video, or a saved desktop screenshot or recording. On this turn it does not post to Slack. Accepts a workspace path or a capture path: ${mediaFormats}. Use attach_file for text, code or documents. Never share secrets.`,
          inputSchema: { path: z.string().min(1).max(4096).describe(capturePathHint), text: SharedFile.shape.text },
        }, async ({ path, text }, extra) => {
          const shared = await shareMedia(path, String(extra.requestId), text, AbortSignal.any([signal, extra.signal]))
          if (shared.ok) return result(shownInWebChat(shared.kind))
          return failedTool(`publication.${shared.reason ?? "transfer_failed"}`, shared.message)
        })
        if (grant.previewsEnabled) server.registerTool("publish_preview", {
          description: "Post an Open preview card for a running HTTP app. Specify port, or ports ordered with the main app first. Reuse the same name to update the app without changing the main preview URL.",
          inputSchema: { name: PreviewName, port: PreviewPort.optional(), ports: PreviewPorts.optional() },
        }, async ({ name, port, ports }, extra) => {
          if ((port === undefined) === (ports === undefined)) return failedTool("publication.invalid_metadata", "Specify either port or ports.")
          const status = await publish({ kind: "preview", name, port, ports }, extra.signal)
          if (typeof status === "number" && status >= 200 && status < 300) return result("Published an Open preview card in chat.")
          const { errorClass, message } = publishFailure(status)
          return failedTool(errorClass, message)
        })
        return server
      })
    },
    end: () => {
      current = undefined
      return mcp.end()
    },
  }
}
