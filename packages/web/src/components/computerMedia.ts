import type { ComputerMedia } from "@commit/shared"
import { defaultUrlTransform, type UrlTransform } from "react-markdown"

export function mediaUrl(sessionId: string, item: ComputerMedia) {
  return `/api/sessions/${sessionId}/computer/media/${item.id}`
}

export function mediaName(item: ComputerMedia) {
  return item.id + (item.kind === "recording" ? ".mp4" : ".png")
}

// An agent can link to a capture using its sandbox path. Only resolve files
// published in this session, and keep the path out of the download request.
export function captureLinks(sessionId: string, media: ComputerMedia[] = []): UrlTransform {
  return (url, key, node) => {
    if (key !== "href" || !url.startsWith("sandbox:/")) return defaultUrlTransform(url)
    const name = url.slice(url.lastIndexOf("/") + 1)
    const file = media.find(item => mediaName(item) === name)
    if (!file) return undefined
    node.properties.download = "commit-" + name
    return mediaUrl(sessionId, file)
  }
}
