import type { ComputerMedia } from "@moyai/shared"
import { defaultUrlTransform, type UrlTransform } from "react-markdown"
import type { SessionTimeline } from "./sessionTimeline"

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

export interface ResultCover { kind: "image" | "video"; url: string; name: string; shown: boolean }

/** The picture that stands for a session's result: the file the agent named, else the newest image or recording
    from the latest turn. It only picks from media this reader's chat already holds, and never makes one up.
    `shown` says the chat already ends on it. */
export function resultCover(sessionId: string, items: SessionTimeline["items"], captures: ComputerMedia[] = [], named?: string): ResultCover | undefined {
  const turn = items.map(item => item.kind === "message" && item.event.kind === "user_message").lastIndexOf(true)
  const session = encodeURIComponent(sessionId)
  const found: Array<ResultCover & { names: string[]; latest: boolean }> = []
  items.forEach((item, index) => {
    const place = { shown: index === items.length - 1, latest: index > turn }
    if (item.kind === "image") found.push({ kind: "image", name: item.name, names: [item.name], ...place,
      url: `/api/sessions/${encodeURIComponent(item.sessionId)}/images/${item.name}` })
    if (item.kind === "media") found.push({ kind: item.file.kind, name: item.file.filename, names: [item.file.filename, item.file.name], ...place,
      url: `/api/sessions/${encodeURIComponent(item.sessionId)}/media/${item.file.name}` })
    // attach_file is for documents, but an attached picture is still a picture.
    if (item.kind === "artifact" && /\.(png|jpe?g|gif|webp)$/i.test(item.artifact.name)) found.push({ kind: "image",
      name: item.artifact.name, names: [item.artifact.name], ...place, url: `/api/sessions/${session}/artifacts/${item.artifact.id}` })
  })
  // What the agent chose to show comes before a raw capture of the screen.
  const since = items[turn]?.kind === "message" ? items[turn].event.createdAt : ""
  found.unshift(...captures.map(item => ({ kind: item.kind === "recording" ? "video" as const : "image" as const, name: mediaName(item),
    names: [mediaName(item)], shown: false, latest: item.createdAt >= since, url: mediaUrl(sessionId, item) })))
  found.reverse()
  const cover = (named && found.find(item => item.names.includes(named))) || found.find(item => item.latest)
  return cover && { kind: cover.kind, url: cover.url, name: cover.name, shown: cover.shown }
}
