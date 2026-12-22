import { randomUUID } from "node:crypto"
import { posix } from "node:path"
import { Readable } from "node:stream"
import { MAX_UPLOADS, SESSION_WORKSPACE_LIMITS, uploadError, type SessionWorkspaceFile, type Upload } from "@moyai/shared"
import type { Bytes } from "../db/attachments.js"
import { checked } from "../routes/uploads.js"

// A parent shares files with a child as ordinary message attachments: the
// child's runner stages them exactly like files a person attached.
export const PARENT_FILE_LIMITS = {
  files: MAX_UPLOADS,
  fileBytes: SESSION_WORKSPACE_LIMITS.sharedFileBytes,
  totalBytes: 2 * SESSION_WORKSPACE_LIMITS.sharedFileBytes,
}

export class ParentFileError extends Error {}

// Mirrors the runner's attachment rule: hidden state, dependencies and
// credentials stay in the parent workspace.
const privateName = /^(?:\.|node_modules$)|credentials|secret|\.(?:pem|key|p12)$/i

export function parentFileError(path: string): string | undefined {
  if (!path || path.length > 1024 || /[\\\p{Cc}]/u.test(path) || path.startsWith("/")) return `Invalid workspace path: ${path}`
  const parts = path.split("/")
  if (parts.some(part => !part || part === "." || part === "..")) return `Use a path relative to your workspace: ${path}`
  if (parts.some(part => privateName.test(part))) return `Hidden, dependency and credential files cannot be shared: ${path}`
  const typeError = uploadError({ name: posix.basename(path), size: 1 })
  if (typeError) return `${path}: ${typeError}`
}

type Draft = (file: Upload, bytes: Bytes) => Promise<void>

/** Normalizes and validates the requested paths. Throws ParentFileError. */
export function parentFilePaths(paths: string[]): string[] {
  const unique = [...new Set(paths.map(path => path.trim().replace(/^(?:\.\/)+/, "")))]
  if (unique.length > PARENT_FILE_LIMITS.files) throw new ParentFileError(`Share at most ${PARENT_FILE_LIMITS.files} files.`)
  for (const path of unique) {
    const error = parentFileError(path)
    if (error) throw new ParentFileError(error)
  }
  return unique
}

/** Appended to the child's prompt. Depends only on the paths, so an idempotent retry builds the same prompt. */
export function withParentFilesNote(prompt: string, paths: string[]) {
  return `${prompt}\n\nFiles shared from the parent session's workspace (attached below, in this order): ${paths.join(", ")}`
}

/**
 * Reads workspace-relative files from the parent sandbox and stores them as
 * attachment drafts owned by the caller, ready for the child's turn to claim.
 * Every file is read and checked before any draft is stored.
 */
export async function shareParentFiles(
  paths: string[], read: (path: string) => Promise<SessionWorkspaceFile>, draft: Draft,
): Promise<string[]> {
  const unique = parentFilePaths(paths)
  const loaded: Array<{ path: string; name: string; bytes: Buffer }> = []
  let total = 0
  for (const path of unique) {
    let file: SessionWorkspaceFile
    try { file = await read(path) } catch (error) {
      throw new ParentFileError(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (file.truncated || file.size > PARENT_FILE_LIMITS.fileBytes) {
      throw new ParentFileError(`${path} is larger than ${PARENT_FILE_LIMITS.fileBytes / 1024 / 1024} MiB.`)
    }
    const bytes = Buffer.from(file.content, "base64")
    if (bytes.length !== file.size) throw new ParentFileError(`${path} changed while it was read.`)
    total += bytes.length
    if (total > PARENT_FILE_LIMITS.totalBytes) {
      throw new ParentFileError(`Shared files exceed ${PARENT_FILE_LIMITS.totalBytes / 1024 / 1024} MiB in total.`)
    }
    const name = posix.basename(path)
    const sizeError = uploadError({ name, size: bytes.length })
    if (sizeError) throw new ParentFileError(`${path}: ${sizeError}`)
    try {
      for await (const _ of checked(name, Readable.from([bytes]))) { /* validate contents against the extension */ }
    } catch (error) {
      throw new ParentFileError(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
    loaded.push({ path, name, bytes })
  }
  const uploads: string[] = []
  for (const { name, bytes } of loaded) {
    const file = { id: randomUUID(), name, size: bytes.length }
    await draft(file, { size: bytes.length, signal: new AbortController().signal, read: async () => Readable.from([bytes]) })
    uploads.push(file.id)
  }
  return uploads
}
