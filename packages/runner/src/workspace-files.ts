import { constants } from "node:fs"
import { lstat, open, opendir, type FileHandle } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { MEDIA_SNIFF_BYTES, SESSION_WORKSPACE_LIMITS, workspaceMediaType, type SessionWorkspaceEntry, type SessionWorkspaceFile, type SessionWorkspaceListing, type WorkspaceMediaType } from "@moyai/shared"
import { invalidRelativePath, withCheckout } from "./session-git.js"

export class WorkspaceReadError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

function entryKind(entry: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }): SessionWorkspaceEntry["kind"] {
  if (entry.isDirectory()) return "dir"
  if (entry.isFile()) return "file"
  if (entry.isSymbolicLink()) return "symlink"
  return "other"
}

/**
 * Lists a directory inside the workspace. The directory is resolved and pinned with the
 * same containment rules as Git checkouts, so a symlinked path cannot escape the root.
 */
export async function listWorkspaceDirectory(root: string, dir: string): Promise<SessionWorkspaceListing> {
  if (dir !== "." && (dir.length > 1024 || invalidRelativePath(dir))) {
    throw new WorkspaceReadError("Invalid folder path.", 400)
  }
  const listing = await withCheckout(root, dir, async cwd => {
    const handle = await opendir(cwd).catch(() => null)
    if (!handle) return null
    // Scan names beyond the response limit so sorting happens before truncation; otherwise
    // readdir order would decide which entries a large folder keeps.
    const scanLimit = SESSION_WORKSPACE_LIMITS.entries * 20
    const names: Array<{ name: string; kind: SessionWorkspaceEntry["kind"] }> = []
    let truncated = false
    for await (const entry of handle) {
      if (names.length >= scanLimit) {
        truncated = true
        break
      }
      names.push({ name: entry.name, kind: entryKind(entry) })
    }
    names.sort((a, b) => (a.kind === "dir" ? 0 : 1) - (b.kind === "dir" ? 0 : 1) || a.name.localeCompare(b.name))
    const kept = names.slice(0, SESSION_WORKSPACE_LIMITS.entries)
    truncated ||= kept.length < names.length
    const entries: SessionWorkspaceEntry[] = []
    for (const { name, kind } of kept) {
      const size = kind === "file"
        ? await lstat(join(cwd, name)).then(stats => stats.size, () => undefined)
        : undefined
      entries.push({ name, kind, ...(size === undefined ? {} : { size }) })
    }
    return { entries, truncated }
  })
  if (!listing) throw new WorkspaceReadError("This folder does not exist in the workspace.", 404)
  return listing
}

function looksBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8192).includes(0)
}

/**
 * Opens a regular workspace file. The parent directory is pinned like a checkout and the
 * file itself is opened with O_NOFOLLOW, so symlinks never escape the root.
 */
async function openWorkspaceFile(root: string, file: string): Promise<{ handle: FileHandle; size: number }> {
  if (file.length > 1024 || invalidRelativePath(file)) throw new WorkspaceReadError("Invalid file path.", 400)
  const opened = await withCheckout(root, dirname(file), async cwd => {
    // O_NONBLOCK keeps a reader-less FIFO from blocking the open; regular file reads are unaffected.
    const handle = await open(join(cwd, basename(file)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
    if (!handle) return
    const stats = await handle.stat().catch(() => null)
    if (stats?.isFile()) return { handle, size: stats.size }
    await handle.close()
  })
  if (!opened) throw new WorkspaceReadError("This file does not exist in the workspace.", 404)
  return opened
}

/** Opens a PDF or video to stream, typed from its bytes. The caller closes the handle. */
export async function openWorkspaceMedia(root: string, file: string): Promise<{ handle: FileHandle; size: number; type: WorkspaceMediaType }> {
  const { handle, size } = await openWorkspaceFile(root, file)
  try {
    const head = Buffer.alloc(Math.min(size, MEDIA_SNIFF_BYTES))
    await handle.read(head, 0, head.length, 0)
    const type = workspaceMediaType(head)
    if (!type) throw new WorkspaceReadError("This file has no preview.", 415)
    return { handle, size, type }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/** Reads the start of a workspace file for preview. */
export async function readWorkspaceFile(
  root: string, file: string, maxBytes: number = SESSION_WORKSPACE_LIMITS.fileBytes,
): Promise<SessionWorkspaceFile> {
  const { handle, size } = await openWorkspaceFile(root, file)
  try {
    const length = Math.min(size, maxBytes)
    const bytes = Buffer.alloc(length)
    const { bytesRead } = await handle.read(bytes, 0, length, 0)
    const read = bytes.subarray(0, bytesRead)
    return { content: read.toString("base64"), size, truncated: size > bytesRead, binary: looksBinary(read) }
  } finally {
    await handle.close()
  }
}
