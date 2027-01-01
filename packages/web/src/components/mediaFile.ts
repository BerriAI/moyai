import type { ComputerMedia } from "@moyai/shared"

// Kept apart from computerMedia, which imports the Markdown parser that the first screen does not load.
export function mediaUrl(sessionId: string, item: ComputerMedia) {
  return `/api/sessions/${sessionId}/computer/media/${item.id}`
}

export function mediaName(item: ComputerMedia) {
  return item.id + (item.kind === "recording" ? ".mp4" : ".png")
}
