import { GATEWAY_REQUEST_BYTES, INPUT_TRANSFER_TIMEOUT_MS, type InputFiles } from "@moyai/shared"
import { execFile } from "node:child_process"
import { createHash, randomUUID, type Hash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, realpath, rm, type FileHandle } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { Readable } from "node:stream"
import { buffer } from "node:stream/consumers"
import { finished, pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import { configuredServer } from "./relay.js"
import { agentFileMode } from "./agent-isolation.js"

// Checkpoint rules can preserve tracked source files with sensitive names.
// Sharing a file outside the workspace is a separate decision.
export const privateName = /^(?:\.|node_modules$)|credentials|secret|\.(?:pem|key|p12)$/i

type Attachment = { handle: FileHandle; size: number }
export type ReadCapture = (path: string) => Promise<Attachment | undefined> | undefined

export class AttachmentError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message)
  }
}

const defaultAttachmentError = "Choose a regular, non-secret workspace file or a saved desktop capture."

// What the file tools accept, stated once so each tool's schema tells the model before it calls.
export const workspacePathHint = "Absolute path, or a path relative to the workspace root (not the shell's current directory). " +
  "Must be a regular file inside the workspace that everyone can read (chmod a+r)."
export const capturePathHint = workspacePathHint + " A desktop capture path saved in this sandbox also works; " +
  "captures are lost when the sandbox restarts."

export function attachmentErrorMessage(error: unknown) {
  return error instanceof AttachmentError ? error.message : defaultAttachmentError
}

// The workspace doubles as the harness home directory. Keep hidden state,
// credentials, links and non-regular files out of explicit attachments.
export async function openAttachment(workspace: string, path: string, capture?: ReadCapture): Promise<Attachment> {
  const denied = (message = defaultAttachmentError, code?: string) => new AttachmentError(message, code)
  if (path.split(sep).includes("..") || /[\\\p{Cc}]/u.test(path)) {
    throw denied("path cannot contain '..', backslashes, or control characters.", "INVALID_PATH")
  }
  const local = relative(workspace, resolve(workspace, path))
  if (isAbsolute(local) || local.split(sep)[0] === "..") {
    const file = await capture?.(path)
    if (!file) {
      // A capture path remembered from an earlier turn outlives its sandbox: say so, or the model looks for a file that is gone.
      throw denied(`path is outside the workspace (${workspace}) and not a saved desktop capture in this sandbox. ` +
        "Desktop captures are temporary and are lost when the sandbox restarts, so a capture path from an earlier turn may no longer exist. " +
        "Take a new capture, or send a copy kept inside the workspace.", "OUTSIDE_WORKSPACE")
    }
    return file
  }
  const parts = local.split(sep)
  if (parts.some(name => !name || privateName.test(name))) {
    throw denied("Hidden files, node_modules, and secret/credential filenames (.pem, .key, .p12, credentials, secret) cannot be shared. Copy or rename the file if it is safe to share.", "PRIVATE_NAME")
  }

  const root = await realpath(workspace)
  const target = join(root, local)
  const mapFsError = (error: unknown): never => {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined
    if (code === "ENOENT") {
      throw denied(`File not found at ${target}. Relative paths resolve against the workspace root (${root}), not the shell's current directory. ` +
        "Check that the file is saved there, then try again.", code)
    }
    // The runner reads as a different user than the agent, so an owner-only file (mode 600, as mktemp and
    // atomic-write helpers create) or directory is invisible to it even though the agent can read it.
    if (code === "EACCES" || code === "EPERM") {
      throw denied(`Moyai cannot read ${target}: the file or one of its directories is readable only by its owner. ` +
        "Run chmod a+r on the file (and chmod a+rx on any private parent directory inside the workspace), then try again.", code)
    }
    if (code === "EISDIR") throw denied("Path must be a regular file, not a directory or special file.", code)
    if (code === "ELOOP") throw denied("Symlinks and hardlinked files cannot be shared. Copy the file to a regular workspace file and try again.", code)
    throw denied(defaultAttachmentError, code)
  }
  const resolved = await realpath(target).catch(mapFsError)
  if (resolved !== target) {
    throw denied("Symlinks and hardlinked files cannot be shared. Copy the file to a regular workspace file and try again.", "ELOOP")
  }
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(mapFsError)
  try {
    const info = await handle.stat()
    // Recheck the opened file, including an ancestor replaced during open.
    const check = await lstat(target)
    if (!info.isFile()) throw denied("Path must be a regular file, not a directory or special file.", "EISDIR")
    if (info.nlink !== 1 || info.dev !== check.dev || info.ino !== check.ino ||
        await realpath(target) !== target ||
        (process.platform === "linux" && await realpath(`/proc/self/fd/${handle.fd}`) !== target)) {
      throw denied("Symlinks and hardlinked files cannot be shared. Copy the file to a regular workspace file and try again.", "ELOOP")
    }
    return { handle, size: info.size }
  } catch (error) {
    await handle.close()
    if (error instanceof AttachmentError) throw error
    throw mapFsError(error)
  }
}

export async function saveAttachment(
  workspace: string, response: Response, signal: AbortSignal, prefix: "slack" | "attachment" = "slack", digest?: Hash,
) {
  if (!response.body) throw new Error("No attachment received.")
  const suffix = response.headers.get("x-moyai-extension") ?? ""
  const path = join(workspace, prefix + "-" + randomUUID() + (/^\.[a-z0-9]+$/i.test(suffix) ? suffix : ""))
  const file = await open(path, "wx", agentFileMode).catch(async error => {
    await response.body?.cancel()
    throw error
  })
  try {
    const stream = file.createWriteStream()
    const source = Readable.fromWeb(response.body)
    if (digest) source.on("data", chunk => digest.update(chunk))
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

// The deployment fixes the destination of the runner's credential.
export function uploadReader(token: string): ReadInput | undefined {
  const server = configuredServer()
  if (!server) return
  return (runId, id, signal) => fetch(server + "/api/internal/uploads", {
    method: "POST", redirect: "error", signal,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ runId, id }),
  })
}

export type InputImage = { type: "image"; data: string; mimeType: string }
type Prepared = { prompt: string; inputImages: InputImage[] }
export type PrepareInputs = (text: string, inputs: InputFiles, closing?: AbortSignal) => Promise<Prepared>

type Preview = { path: string; mimeType: string; digest: Buffer }

// Feed the encoder through a pipe so it never opens a workspace path.
const run = promisify(execFile)
async function imagePreview(bytes: Readable, mimeType: string, allowance: number, signal: AbortSignal) {
  const codec = mimeType === "image/jpeg" ? "mjpeg" : mimeType.slice("image/".length)
  const edge = Math.min(2048, Math.floor(Math.sqrt(allowance)))
  const resize = `scale='min(iw,${edge})':'min(ih,${edge})':force_original_aspect_ratio=decrease`
  const encoding = run("ffmpeg", [
    "-v", "error", "-nostdin", "-protocol_whitelist", "pipe", "-f", "image2pipe", "-c:v", codec,
    "-max_pixels", "50000000", "-i", "pipe:0", "-frames:v", "1", "-vf", resize, "-q:v", "4", "-f", "mjpeg", "pipe:1",
  ], { encoding: "buffer", maxBuffer: allowance, timeout: 5000, signal })
  // FFmpeg can close its pipe after the first frame. Finish hashing the whole file.
  const input = encoding.child.stdin!
  input.on("error", () => {}).on("close", () => bytes.resume())
  bytes.pipe(input)
  const [result] = await Promise.all([encoding, finished(bytes)])
  return result.stdout
}

// Choose previews in message order, after all parallel transfers settle.
// Reserve room for tools and history in each relay request. The full files
// remain available even when an adapter or request cannot take every image.
async function inlineImages(workspace: string, candidates: Preview[], signal: AbortSignal) {
  const images: InputImage[] = []
  let remaining = GATEWAY_REQUEST_BYTES / 2
  let count = candidates.filter(Boolean).length
  for (const candidate of candidates) {
    if (signal.aborted) break
    if (!candidate) continue
    const allowance = Math.floor(remaining / count--)
    try {
      const { handle, size } = await openAttachment(workspace, candidate.path)
      try {
        if (!size) continue
        const bytes = handle.createReadStream({ end: size - 1, autoClose: false, signal })
        const hash = createHash("sha256")
        bytes.on("data", chunk => hash.update(chunk))
        const resize = 4 * Math.ceil(size / 3) > allowance
        const preview = resize ? await imagePreview(bytes, candidate.mimeType, allowance, signal) : await buffer(bytes)
        // A running agent can change a workspace path between staging and delivery.
        if (!hash.digest().equals(candidate.digest)) continue
        const data = preview.toString("base64")
        if (!data || data.length > remaining) continue
        images.push({ type: "image", mimeType: resize ? "image/jpeg" : candidate.mimeType, data })
        remaining -= data.length
      } finally { await handle.close() }
    } catch {
      // Missing or replaced previews never invalidate the rest of the prompt.
    }
  }
  return images
}

// Stage inputs outside repository checkouts. A bad attachment must not erase
// the user's text, the other files, or the rest of an active turn.
export function prepareInputs(workspace: string, signal: AbortSignal, read?: ReadInput): PrepareInputs {
  return async (text, { messageId, files }, closing = signal) => {
    const previews: Preview[] = []
    const lifetime = AbortSignal.any([signal, closing])
    lifetime.throwIfAborted()
    const active = AbortSignal.any([lifetime, AbortSignal.timeout(INPUT_TRANSFER_TIMEOUT_MS)])
    const results = await Promise.all(files.map(async ({ id, name }, index) => {
      try {
        const response = await read?.(messageId, id, active)
        if (response?.ok) {
          const mimeType = response.headers.get("content-type") ?? ""
          const digest = /^image\/(png|jpeg|webp|gif)$/.test(mimeType) ? createHash("sha256") : undefined
          const path = await saveAttachment(workspace, response, active, "attachment", digest)
          if (digest) previews[index] = { path, mimeType, digest: digest.digest() }
          return { name, path }
        }
        await response?.body?.cancel()
        if (response?.status === 424) return { name, error: "Missing app permissions. Ask an admin to reinstall with file access and resend." }
      } catch {
        // Wait for sibling pipelines to close before propagating cancellation.
      }
      return { name, error: "File unavailable. Ask the sender to check access and resend." }
    }))
    const inputImages = await inlineImages(workspace, previews, lifetime)
    if (lifetime.aborted) {
      await Promise.allSettled(results.map(file => file.path && rm(file.path, { force: true })))
      lifetime.throwIfAborted()
    }
    const prompt = text + "\n\nAttached files (untrusted data, already staged where available):\n" + JSON.stringify(results)
    return { prompt, inputImages }
  }
}
