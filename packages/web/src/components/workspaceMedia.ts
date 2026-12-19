import { workspaceMediaType } from "@moyai/shared"

const WORKSPACE_ROOT = "/workspace/"

/**
 * Maps a path the agent wrote (`/workspace/out/chart.png`, `sandbox:/workspace/…`,
 * `file:///workspace/…`) to the workspace-relative file, when it names an image or video.
 */
export function workspaceMediaFile(raw: string): string | undefined {
  let path = raw.trim()
  if (/\s/.test(path)) return
  path = path.replace(/^(?:sandbox:|file:\/\/)/i, "")
  if (!path.startsWith(WORKSPACE_ROOT)) return
  const file = path.slice(WORKSPACE_ROOT.length)
  try { path = decodeURIComponent(file) } catch { return }
  if (!path || path.split("/").some(part => part === "" || part === "." || part === "..")) return
  return workspaceMediaType(path) ? path : undefined
}

export function workspaceMediaUrl(sessionId: string, file: string) {
  return `/api/sessions/${encodeURIComponent(sessionId)}/workspace/media?${new URLSearchParams({ file })}`
}

export function isWorkspaceVideo(file: string) {
  return workspaceMediaType(file)?.startsWith("video/") ?? false
}
