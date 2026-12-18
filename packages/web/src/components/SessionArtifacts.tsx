import React from "react"
import { Download, GitPullRequestArrow, Package, PanelRight, X } from "lucide-react"
import type { ComputerMedia, Session } from "@moyai/shared"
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

function fileLabel(item: ComputerMedia) {
  const at = new Date(item.createdAt)
  const stamp = `${at.getHours()}`.padStart(2, "0") + "." + `${at.getMinutes()}`.padStart(2, "0") + "." + `${at.getSeconds()}`.padStart(2, "0")
  return `${item.kind}-${stamp}${item.kind === "recording" ? ".mp4" : ".png"}`
}

/**
 * Side panel with the session's deliverables: open pull requests and the
 * captures saved in this session (screenshots and recordings). Available for
 * every session — including ones whose current harness has no computer-use
 * tools.
 */
export function ArtifactsPanel({ media, session, expanded, onExpand, onClose }: {
  media: ComputerMedia[]
  session: Session
  expanded: boolean
  onExpand: (expanded: boolean) => void
  onClose: () => void
}) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = React.useState<ComputerMedia>()
  const url = selected && mediaUrl(session.id, selected)
  const pullRequests = session.pullRequests ?? []
  return (
    <aside className="workspace-panel artifacts-panel" aria-label="Artifacts">
      <div className="workspace-toolbar artifacts-toolbar">
        <Button size="icon" variant="ghost" title={expanded ? "Show chat" : "Expand artifacts"} className="workspace-expand"
          aria-label={expanded ? "Show chat" : "Expand artifacts"} onClick={() => onExpand(!expanded)}><PanelRight /></Button>
        <Button size="icon" variant="ghost" aria-label="Close artifacts" title="Close artifacts" onClick={onClose}><X /></Button>
      </div>
      <div className="workspace-body artifacts-body">
        {pullRequests.length > 0 && <section aria-label="Pull requests">
          <h2>Pull requests</h2>
          <ul className="artifact-prs">
            {pullRequests.map(pr => {
              const repositoryPath = pr.repository.split("/").map(encodeURIComponent).join("/")
              return <li key={`${pr.repository}#${pr.prNumber}`}>
                <a href={`https://github.com/${repositoryPath}/pull/${pr.prNumber}`} target="_blank" rel="noopener noreferrer">
                  <GitPullRequestArrow size={15} aria-hidden />
                  <span className="artifact-pr-name">{pr.repository.split("/").at(-1)}#{pr.prNumber}</span>
                  <small>{pr.branch}</small>
                  <span className="artifact-pr-status" data-status={pr.status}>{pr.status}</span>
                </a>
              </li>
            })}
          </ul>
        </section>}
        <section aria-label="Saved captures">
          <h2>Artifacts</h2>
          <ul className="artifacts-list">
            {media.slice().reverse().map(item => {
              const src = mediaUrl(session.id, item)
              const recording = item.kind === "recording"
              return (
                <li key={item.id} className="artifact-item">
                  <div className="artifact-card">
                    {recording
                      ? <video controls preload="metadata" src={src} />
                      : <button type="button" title="View full size" onClick={() => {
                          setSelected(item)
                          dialog.current?.showModal()
                        }}><img alt={`Screenshot from ${new Date(item.createdAt).toLocaleString()}`} src={src} loading="lazy" /></button>}
                  </div>
                  <a className="artifact-file" href={src} download={"moyai-" + mediaName(item)}
                    title={`Download ${mediaName(item)}`}>
                    <Download size={14} aria-hidden />{fileLabel(item)}
                  </a>
                </li>
              )
            })}
          </ul>
        </section>
      </div>
      <dialog ref={dialog} aria-label="Saved artifact" onClose={() => setSelected(undefined)}>
        {selected && <>
          <div className="artifact-preview-bar">
            <span>{fileLabel(selected)}</span>
            <Button variant="outline" asChild><a href={url} download={"moyai-" + mediaName(selected)}><Download /> Download</a></Button>
            <Button variant="ghost" size="icon" aria-label="Close preview" onClick={() => dialog.current?.close()}><X /></Button>
          </div>
          <img alt="Saved screenshot" src={url} />
        </>}
      </dialog>
    </aside>
  )
}
