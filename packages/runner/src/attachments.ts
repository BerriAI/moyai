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

export async function saveAttachment(workspace: string, response: Response, signal: AbortSignal) {
  if (!response.body) throw new Error("No attachment received.")
  const suffix = response.headers.get("x-moyai-extension") ?? ""
  const path = join(workspace, "slack-" + randomUUID() + (/^\.[a-z0-9]+$/i.test(suffix) ? suffix : ""))
  const file = await open(path, "wx", 0o600).catch(async error => {
    await response.body?.cancel()
    throw error
  })
  try {
    const stream = file.createWriteStream()
    await pipeline(Readable.fromWeb(response.body), stream, { signal })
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
