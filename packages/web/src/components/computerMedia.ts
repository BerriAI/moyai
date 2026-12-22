import type { ComputerMedia } from "@moyai/shared"
import { defaultUrlTransform, type UrlTransform } from "react-markdown"

export function mediaUrl(sessionId: string, item: ComputerMedia) {
  return `/api/sessions/${sessionId}/computer/media/${item.id}`
}

export function mediaName(item: ComputerMedia) {
  return item.id + (item.kind === "recording" ? ".mp4" : ".png")
}

// A markdown image may point at a workspace file. Serve it through the session's
// workspace image route, which sniffs the bytes and only returns small images.
function workspaceImage(sessionId: string, url: string) {
  let path: string
  try {
    path = decodeURIComponent(url.replace(/^sandbox:/, "").replace(/^\/workspace\//, "").replace(/^\/+/, ""))
  } catch {
    return undefined
  }
  if (!path || path.split("/").some(part => !part || part === "." || part === "..")) return undefined
  return `/api/sessions/${encodeURIComponent(sessionId)}/workspace/image?${new URLSearchParams({ file: path })}`
}

// An agent can link to a capture, or show a workspace image, using its sandbox
// path. Only resolve captures published in this session, and keep the path out
// of the download request.
export function captureLinks(sessionId: string, media: ComputerMedia[] = []): UrlTransform {
  return (url, key, node) => {
    const image = key === "src" && (url.startsWith("sandbox:/") || url.startsWith("/workspace/"))
    if (!image && (key !== "href" || !url.startsWith("sandbox:/"))) return defaultUrlTransform(url)
    const name = url.slice(url.lastIndexOf("/") + 1)
    const file = media.find(item => mediaName(item) === name && (!image || item.kind !== "recording"))
    if (image) return file ? mediaUrl(sessionId, file) : workspaceImage(sessionId, url)
    if (!file) return undefined
    node.properties.download = "moyai-" + name
    return mediaUrl(sessionId, file)
  }
}
