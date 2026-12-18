import React from "react"
import { Download, Film, Image, Package, X } from "lucide-react"
import type { ComputerMedia } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { mediaName, mediaUrl } from "./computerMedia"

/**
 * Captures saved in this session (screenshots and recordings), shown in the
 * session header for every session — including ones whose current harness has
 * no computer-use tools and ones where the Computer panel is closed.
 */
export function SessionArtifacts({ media, sessionId }: { media: ComputerMedia[]; sessionId: string }) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = React.useState<ComputerMedia>()
  const url = selected && mediaUrl(sessionId, selected)
  const video = selected?.kind === "recording"
  return (
    <details className="changed-files session-activity session-artifacts">
      <summary><Package size={15} aria-hidden />{media.length} artifact{media.length === 1 ? "" : "s"}</summary>
      <ul aria-label="Artifacts">
        {media.slice().reverse().map(item => (
          <li key={item.id}>
            <button type="button" title={`Preview ${mediaName(item)}`} onClick={() => {
              setSelected(item)
              dialog.current?.showModal()
            }}>
              {item.kind === "recording" ? <Film size={14} aria-hidden /> : <Image size={14} aria-hidden />}
              <span className="artifact-name">{item.kind === "recording" ? "Recording" : "Screenshot"}</span>
              <small>{new Date(item.createdAt).toLocaleString()}</small>
            </button>
            <a href={mediaUrl(sessionId, item)} download={"moyai-" + mediaName(item)}
              aria-label={`Download ${mediaName(item)}`} title="Download"><Download size={14} /></a>
          </li>
        ))}
      </ul>
      <dialog ref={dialog} aria-label="Saved artifact" onClose={() => setSelected(undefined)}>
        {selected && <>
          <div className="artifact-preview-bar">
            <span>{video ? "Recording" : "Screenshot"} at {new Date(selected.createdAt).toLocaleTimeString()}</span>
            <Button variant="outline" asChild><a href={url} download={"moyai-" + mediaName(selected)}><Download /> Download</a></Button>
            <Button variant="ghost" size="icon" aria-label="Close preview" onClick={() => dialog.current?.close()}><X /></Button>
          </div>
          {video ? <video controls autoPlay muted playsInline src={url} /> : <img alt="Saved screenshot" src={url} />}
        </>}
      </dialog>
    </details>
  )
}
