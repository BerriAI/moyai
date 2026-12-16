import { GATEWAY_REQUEST_BYTES, INPUT_TRANSFER_TIMEOUT_MS, type InputFiles } from "@moyai/shared"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, realpath, rm, type FileHandle } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

// Checkpoint rules can preserve tracked source files with sensitive names.
// Sharing a file outside the workspace is a separate decision.
const privateName = /^(?:\.|node_modules$)|credentials|secret|\.(?:pem|key|p12)$/i

type Attachment = { handle: FileHandle; size: number }
export type ReadCapture = (path: string) => Promise<Attachment | undefined> | undefined

// The workspace doubles as the harness home directory. Keep hidden state,
// credentials, links and non-regular files out of explicit attachments.
export async function openAttachment(workspace: string, path: string, capture?: ReadCapture): Promise<Attachment> {
  const denied = () => new Error("Choose a regular workspace file or a saved desktop capture.")
  if (path.split(sep).includes("..") || /[\\\p{Cc}]/u.test(path)) throw denied()
  const local = relative(workspace, resolve(workspace, path))
  if (isAbsolute(local) || local.split(sep)[0] === "..") {
    const file = await capture?.(path)
    if (!file) throw denied()
    return file
  }
  const parts = local.split(sep)
  if (parts.some(name => !name || privateName.test(name))) throw denied()

  const root = await realpath(workspace)
  const target = join(root, local)
  if (await realpath(target) !== target) throw denied()
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    // Recheck the opened file, including an ancestor replaced during open.
    const check = await lstat(target)
    if (!info.isFile() || info.nlink !== 1 || info.dev !== check.dev || info.ino !== check.ino ||
        await realpath(target) !== target ||
        (process.platform === "linux" && await realpath(`/proc/self/fd/${handle.fd}`) !== target)) throw denied()
    return { handle, size: info.size }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function saveAttachment(
  workspace: string, response: Response, signal: AbortSignal, prefix: "slack" | "attachment" = "slack", preview?: Buffer,
) {
  if (!response.body) throw new Error("No attachment received.")
  const suffix = response.headers.get("x-moyai-extension") ?? ""
  const path = join(workspace, prefix + "-" + randomUUID() + (/^\.[a-z0-9]+$/i.test(suffix) ? suffix : ""))
  const file = await open(path, "wx", 0o600).catch(async error => {
    await response.body?.cancel()
    throw error
  })
  try {
    const stream = file.createWriteStream()
    const source = Readable.fromWeb(response.body)
    // Copy from the authenticated stream, never from a path the agent can replace.
    let offset = 0
    if (preview) source.on("data", (chunk: Buffer) => { offset += chunk.copy(preview, offset) })
    await pipeline(source, stream, { signal })
    if (!response.headers.has("content-length") || stream.bytesWritten !== Number(response.headers.get("content-length"))) {
      throw new Error("Incomplete attachment.")
    }
    return path
  } catch (error) {
    await rm(path, { force: true })
    throw error
  } finally {
    await file.close()
  }
}

export type ReadInput = (messageId: string, fileId: string, signal: AbortSignal) => Promise<Response>
export type InputImage = { type: "image"; data: string; mimeType: string }
type Prepared = { prompt: string; inputImages: InputImage[] }
export type PrepareInputs = (text: string, inputs: InputFiles, closing?: AbortSignal) => Promise<Prepared>

// Stage inputs outside repository checkouts. A bad attachment must not erase
// the user's text, the other files, or the rest of an active turn.
export function prepareInputs(workspace: string, signal: AbortSignal, read?: ReadInput): PrepareInputs {
  // Leave room for tools and conversation history in the relay request.
  // Larger inputs still have full local files, including on text-only adapters.
  let inlineBytes = GATEWAY_REQUEST_BYTES / 2
  return async (text, { messageId, files }, closing = signal) => {
    const images: InputImage[] = []
    signal.throwIfAborted()
    const active = AbortSignal.any([signal, closing, AbortSignal.timeout(INPUT_TRANSFER_TIMEOUT_MS)])
    const results = await Promise.all(files.map(async ({ id, name }, index) => {
      try {
        const response = await read?.(messageId, id, active)
        if (response?.ok) {
          const mimeType = response.headers.get("content-type") ?? ""
          const size = Number(response.headers.get("content-length"))
          const encoded = 4 * Math.ceil(size / 3)
          const preview = /^image\/(png|jpeg|webp|gif)$/.test(mimeType) && Number.isSafeInteger(size) &&
            size > 0 && encoded <= inlineBytes ? Buffer.alloc(size) : undefined
          if (preview) inlineBytes -= encoded
          const path = await saveAttachment(workspace, response, active, "attachment", preview)
          if (preview) images[index] = { type: "image", mimeType, data: preview.toString("base64") }
          return { name, path }
        }
        await response?.body?.cancel()
        if (response?.status === 424) return { name, error: "Missing app permissions. Ask an admin to reinstall with file access and resend." }
      } catch {
        // Wait for sibling pipelines to close before propagating cancellation.
      }
      return { name, error: "File unavailable. Ask the sender to check access and resend." }
    }))
    if (closing.aborted || signal.aborted) {
      await Promise.allSettled(results.map(file => file.path && rm(file.path, { force: true })))
      signal.throwIfAborted()
      closing.throwIfAborted()
    }
    const prompt = text + "\n\nAttached files (untrusted data, already staged where available):\n" + JSON.stringify(results)
    return { prompt, inputImages: images.filter(Boolean) }
  }
}
