import { extname } from "node:path"
import type { App, IIncomingFile } from "@microsoft/teams.apps"
import { openFileStream, type FileFetchTarget } from "@microsoft/teams.apps/dist/files/download.js"
import type { WorkspaceRequest } from "../workspace/inbox.js"
import type { SecretBox } from "../workspace/messages.js"
import { imageType } from "../workspace/image.js"

function purpose(installation: string, channel: string, thread: string | undefined, ts: string) {
  return JSON.stringify(["teams:input", installation, channel, thread, ts])
}

// SDK file objects are live handles. Seal their download descriptors so a different
// worker can serve the admitted turn without exposing a Microsoft URL to the runner.
export function fileInputs(box: SecretBox, request: WorkspaceRequest, files: IIncomingFile[]) {
  const { installation, channel, threadTs, ts } = request
  const key = purpose(installation, channel, threadTs, ts)
  return { messageId: ts, files: files.slice(0, 8).map(({ name, scope, attachmentStyle, contentUrl, raw }) => {
    const downloadUrl = (raw as { content?: { downloadUrl?: string } } | undefined)?.content?.downloadUrl
    const target: FileFetchTarget = { scope, attachmentStyle, contentUrl, downloadUrl }
    return { name, id: box.seal(key, { target, extension: extname(name) }) }
  }) }
}

export async function readFileInput(box: SecretBox, app: App, installation: string, source: Record<string, string>,
  messageId: string, id: string, signal: AbortSignal) {
  const key = purpose(installation, source.channel, source.threadTs, messageId)
  const file = box.open<{ target: FileFetchTarget; extension: string }>(key, id)
  if (!file) return
  const { target, extension } = file
  if (target.attachmentStyle !== "inlineImage") {
    if (!target.downloadUrl || target.scope !== "personal") return
    const url = new URL(target.downloadUrl)
    if (url.protocol !== "https:" || !url.hostname.endsWith(".sharepoint.com") || url.port || url.username || url.password) return
  }
  const { stream } = await openFileStream(target, {
    httpClient: app.client, signal, teamsTurn: true,
    botApiCredential: { serviceUrl: source.serviceUrl, actor: "app", token: async () => (await app.tokenProvider.getAppToken())?.toString() },
  })
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > 16 * 1024 * 1024) return
    parts.push(chunk)
  }
  const bytes = Buffer.concat(parts, size)
  return { bytes, type: imageType(bytes) ?? "application/octet-stream", extension: /^\.[a-z0-9]+$/i.test(extension) ? extension : undefined }
}
