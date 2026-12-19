import { constants } from "node:fs"
import { lstat, open, opendir } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { SESSION_WORKSPACE_LIMITS, workspaceMediaType, type SessionWorkspaceEntry, type SessionWorkspaceFile, type SessionWorkspaceListing } from "@moyai/shared"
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
 * Reads the start of a workspace file for preview. The parent directory is pinned like a
 * checkout and the file itself is opened with O_NOFOLLOW, so symlinks never escape the root.
 */
export async function readWorkspaceFile(root: string, file: string): Promise<SessionWorkspaceFile> {
  if (file.length > 1024 || invalidRelativePath(file)) throw new WorkspaceReadError("Invalid file path.", 400)
  const parent = dirname(file)
  const name = basename(file)
  const content = await withCheckout(root, parent === "." ? "." : parent, async cwd => {
    // O_NONBLOCK keeps a reader-less FIFO from blocking the open; regular file reads are unaffected.
    const handle = await open(join(cwd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
    if (!handle) return null
    try {
      const stats = await handle.stat()
      if (!stats.isFile()) return null
      const length = Math.min(stats.size, SESSION_WORKSPACE_LIMITS.fileBytes)
      const bytes = Buffer.alloc(length)
      const { bytesRead } = await handle.read(bytes, 0, length, 0)
      const read = bytes.subarray(0, bytesRead)
      return {
        content: read.toString("base64"),
        size: stats.size,
        truncated: stats.size > bytesRead,
        binary: looksBinary(read),
      }
    } finally {
      await handle.close()
    }
  })
  if (!content) throw new WorkspaceReadError("This file does not exist in the workspace.", 404)
  return content
}

/**
 * Reads a whole image or video from the workspace so the web app can display it. Uses the
 * same containment as previews; only known media extensions are served, with a fixed type.
 */
export async function readWorkspaceMedia(root: string, file: string): Promise<{ bytes: Buffer; type: string }> {
  if (file.length > 1024 || invalidRelativePath(file)) throw new WorkspaceReadError("Invalid file path.", 400)
  const type = workspaceMediaType(file)
  if (!type) throw new WorkspaceReadError("This file is not an image or video.", 415)
  const parent = dirname(file)
  const name = basename(file)
  const bytes = await withCheckout(root, parent === "." ? "." : parent, async cwd => {
    const handle = await open(join(cwd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
    if (!handle) return null
    try {
      const stats = await handle.stat()
      if (!stats.isFile()) return null
      if (stats.size > SESSION_WORKSPACE_LIMITS.mediaBytes) return "too_large" as const
      const buffer = Buffer.alloc(stats.size)
      const { bytesRead } = await handle.read(buffer, 0, stats.size, 0)
      return buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  })
  if (bytes === "too_large") throw new WorkspaceReadError("This file is too large to show.", 413)
  if (!bytes) throw new WorkspaceReadError("This file does not exist in the workspace.", 404)
  return { bytes, type }
}
