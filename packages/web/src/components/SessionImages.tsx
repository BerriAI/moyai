import React from "react"
import { ChevronLeft, ChevronRight, Download, X } from "lucide-react"
import { IMAGE_EXTENSIONS } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { workspaceImageUrl } from "./computerMedia"
import type { SessionTimeline } from "./sessionTimeline"

export interface SessionImage {
  id: string
  /** The timeline row the image belongs to. */
  itemId: string
  name: string
  src: string
}

/** Every image in the conversation, in order: ones the agent opened, generated or shared. */
export function sessionImages(sessionId: string, items: SessionTimeline["items"], workspaceReady: boolean): SessionImage[] {
  const images = new Map<string, SessionImage>()
  for (const item of items) {
    if (item.kind === "image") {
      images.set(item.id, { id: item.id, itemId: item.id, name: item.name, src: `/api/sessions/${encodeURIComponent(item.sessionId)}/images/${item.name}` })
    } else if (item.kind === "media" && item.file.kind === "image") {
      images.set(item.id, { id: item.id, itemId: item.id, name: item.file.filename,
        src: `/api/sessions/${encodeURIComponent(item.sessionId)}/media/${item.file.name}` })
    } else if (item.kind === "activity" && workspaceReady) {
      for (const { id, state, details } of item.tools) {
        const path = details?.path
        if (state !== "done" || details?.command || !path?.startsWith("/workspace/") || !IMAGE_EXTENSIONS.test(path)) continue
        const file = path.slice("/workspace/".length)
        // The message already shows files the user attached.
        if (/^attachment-[\da-f-]{36}\./i.test(file)) continue
        // The workspace only has the newest version, so show it where the agent last opened it.
        images.delete(path)
        images.set(path, { id, itemId: item.id, name: file.split("/").at(-1)!, src: `${workspaceImageUrl(sessionId, file)}&v=${encodeURIComponent(id)}` })
      }
    }
  }
  return [...images.values()]
}

export function ImageStrip({ images, onView }: { images: SessionImage[]; onView: (id: string) => void }) {
  if (!images.length) return null
  return <div className="image-strip">
    {images.map(image => <Thumbnail key={image.id} image={image} onView={onView} />)}
  </div>
}

function Thumbnail({ image, onView }: { image: SessionImage; onView: (id: string) => void }) {
  const [failed, setFailed] = React.useState(false)
  // The file may have been deleted since. The tool row still names it.
  if (failed) return null
  return <button type="button" title={image.name} aria-label={`View ${image.name}`} onClick={() => onView(image.id)}>
    <img src={image.src} alt={image.name} loading="lazy" onError={() => setFailed(true)} />
  </button>
}

export function ImageViewer({ images, viewing, onView, onClose }: {
  images: SessionImage[]; viewing: string; onView: (id: string) => void; onClose: () => void
}) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [failed, setFailed] = React.useState<string>()
  const at = images.findIndex(image => image.id === viewing)
  const image = images[at]
  React.useEffect(() => { if (image) dialog.current?.showModal() }, [Boolean(image)])
  // The agent opened a newer version of this file, or the workspace paused.
  React.useEffect(() => { if (!image) onClose() }, [image, onClose])
  if (!image) return null
  // The step buttons stay focusable at either end, so the arrow keys keep working.
  const step = (delta: number) => { const next = images[at + delta]; if (next) onView(next.id) }
  return <dialog ref={dialog} className="image-viewer" aria-label="Image viewer" onClose={onClose}
    onClick={event => { if (event.target === event.currentTarget) dialog.current?.close() }}
    onKeyDown={event => {
      if (event.key === "ArrowLeft") step(-1)
      else if (event.key === "ArrowRight") step(1)
      else return
      event.preventDefault()
    }}>
    <div className="session-media-preview-bar">
      <span>{image.name}</span>
      <Button variant="ghost" size="icon" aria-label="Previous image" title="Previous image" aria-disabled={at === 0} onClick={() => step(-1)}><ChevronLeft /></Button>
      <small aria-live="polite">{at + 1} of {images.length}</small>
      <Button variant="ghost" size="icon" aria-label="Next image" title="Next image" aria-disabled={at === images.length - 1} onClick={() => step(1)}><ChevronRight /></Button>
      <Button variant="ghost" size="icon" asChild><a href={image.src} download={image.name} aria-label="Download image" title="Download image"><Download /></a></Button>
      <Button variant="ghost" size="icon" aria-label="Close image viewer" title="Close" onClick={() => dialog.current?.close()}><X /></Button>
    </div>
    {failed === image.id ? <p>This image is no longer available.</p>
      : <img key={image.id} src={image.src} alt={image.name} onError={() => setFailed(image.id)} />}
  </dialog>
}
