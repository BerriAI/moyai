import React from "react"
import { Download, Film, Image, Package, PanelRight, X } from "lucide-react"
import type { ComputerMedia } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { mediaName, mediaUrl } from "./computerMedia"

export function ArtifactsButton({ media, open, onToggle }: { media: ComputerMedia[]; open: boolean; onToggle: () => void }) {
  if (!media.length) return null
  return (
    <Button size="sm" variant={open ? "secondary" : "outline"} aria-expanded={open}
      title="View this session’s saved screenshots and recordings" onClick={onToggle}>
      <Package /> {media.length} artifact{media.length === 1 ? "" : "s"}
    </Button>
  )
}

/**
 * Side panel listing the captures saved in this session (screenshots and
 * recordings), available for every session — including ones whose current
 * harness has no computer-use tools.
 */
export function ArtifactsPanel({ media, sessionId, expanded, onExpand, onClose }: {
  media: ComputerMedia[]
  sessionId: string
  expanded: boolean
  onExpand: (expanded: boolean) => void
  onClose: () => void
}) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = React.useState<ComputerMedia>()
  const url = selected && mediaUrl(sessionId, selected)
  return (
    <aside className="workspace-panel artifacts-panel" aria-label="Artifacts">
      <div className="workspace-toolbar">
        <span className="artifacts-title">Artifacts</span>
        <Button size="icon" variant="ghost" title={expanded ? "Show chat" : "Expand artifacts"} className="workspace-expand"
          aria-label={expanded ? "Show chat" : "Expand artifacts"} onClick={() => onExpand(!expanded)}><PanelRight /></Button>
        <Button size="icon" variant="ghost" aria-label="Close artifacts" title="Close artifacts" onClick={onClose}><X /></Button>
      </div>
      <ul className="workspace-body artifacts-list">
        {media.slice().reverse().map(item => {
          const src = mediaUrl(sessionId, item)
          const recording = item.kind === "recording"
          return (
            <li key={item.id} className="artifact-card">
              {recording
                ? <video controls preload="metadata" src={src} />
                : <button type="button" title="View full size" onClick={() => {
                    setSelected(item)
                    dialog.current?.showModal()
                  }}><img alt={`Screenshot from ${new Date(item.createdAt).toLocaleString()}`} src={src} loading="lazy" /></button>}
              <div className="artifact-card-meta">
                {recording ? <Film size={14} aria-hidden /> : <Image size={14} aria-hidden />}
                <span className="artifact-name">{recording ? "Recording" : "Screenshot"}</span>
                <small>{new Date(item.createdAt).toLocaleString()}</small>
                <a href={src} download={"moyai-" + mediaName(item)}
                  aria-label={`Download ${mediaName(item)}`} title="Download"><Download size={15} /></a>
              </div>
            </li>
          )
        })}
      </ul>
      <dialog ref={dialog} aria-label="Saved artifact" onClose={() => setSelected(undefined)}>
        {selected && <>
          <div className="artifact-preview-bar">
            <span>Screenshot at {new Date(selected.createdAt).toLocaleTimeString()}</span>
            <Button variant="outline" asChild><a href={url} download={"moyai-" + mediaName(selected)}><Download /> Download</a></Button>
            <Button variant="ghost" size="icon" aria-label="Close preview" onClick={() => dialog.current?.close()}><X /></Button>
          </div>
          <img alt="Saved screenshot" src={url} />
        </>}
      </dialog>
    </aside>
  )
}
