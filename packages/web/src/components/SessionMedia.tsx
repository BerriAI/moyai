import React from "react"
import { Download, GitPullRequestArrow, Images, PanelRight, X } from "lucide-react"
import type { ComputerMedia, PullRequestRef, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { reviewablePullRequests } from "./pullRequestState"
import { mediaName, mediaUrl } from "./computerMedia"

/** `prCount` leaves out the pull requests that open in their own panel. */
export function SessionMediaButton({ media, prCount, open, onToggle }: { media: ComputerMedia[]; prCount: number; open: boolean; onToggle: () => void }) {
  if (!media.length && !prCount) return null
  return (
    <Button size="sm" variant={open ? "secondary" : "outline"} aria-expanded={open}
      title={media.length ? "View this session’s saved screenshots and recordings" : "View this session’s pull requests"} onClick={onToggle}>
      {media.length ? <><Images /> Media ({media.length})</> : <><GitPullRequestArrow /> Pull requests ({prCount})</>}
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
export function SessionMediaPanel({ media, session, expanded, onExpand, onClose, onOpenPullRequest }: {
  media: ComputerMedia[]
  session: Session
  expanded: boolean
  onExpand: (expanded: boolean) => void
  onClose: () => void
  onOpenPullRequest?: (pr: PullRequestRef) => void
}) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = React.useState<ComputerMedia>()
  const url = selected && mediaUrl(session.id, selected)
  const pullRequests = session.pullRequests ?? []
  const title = media.length || !pullRequests.length ? "Session media" : "Pull requests"
  return (
    <aside className="workspace-panel session-media-panel" aria-label={title}>
      <div className="workspace-toolbar session-media-toolbar">
        <strong>{title}</strong>
        <Button size="icon" variant="ghost" title={expanded ? "Show chat" : `Expand ${title.toLowerCase()}`} className="workspace-expand"
          aria-label={expanded ? "Show chat" : `Expand ${title.toLowerCase()}`} onClick={() => onExpand(!expanded)}><PanelRight /></Button>
        <Button size="icon" variant="ghost" aria-label={`Close ${title.toLowerCase()}`} title={`Close ${title.toLowerCase()}`} onClick={onClose}><X /></Button>
      </div>
      <div className="workspace-body session-media-body">
        {!media.length && !pullRequests.length && <p role="status">Loading session media…</p>}
        {pullRequests.length > 0 && <section aria-label="Pull requests">
          {media.length > 0 && <h2>Pull requests</h2>}
          <ul className="session-media-prs">
            {pullRequests.map(pr => {
              const repositoryPath = pr.repository.split("/").map(encodeURIComponent).join("/")
              const content = <>
                <GitPullRequestArrow size={15} aria-hidden />
                <span className="session-media-pr-name">{pr.repository.split("/").at(-1)}#{pr.prNumber}</span>
                <small>{pr.branch}</small>
                <span className="session-media-pr-status" data-status={pr.status}>{pr.status}</span>
              </>
              const [reviewable] = reviewablePullRequests([pr])
              return <li key={`${pr.repository}#${pr.prNumber}`}>
                {reviewable && onOpenPullRequest
                  ? <button type="button" onClick={() => onOpenPullRequest(reviewable)}>{content}</button>
                  : <a href={`https://github.com/${repositoryPath}/pull/${pr.prNumber}`} target="_blank" rel="noopener noreferrer">{content}</a>}
              </li>
            })}
          </ul>
        </section>}
        {media.length > 0 && <section aria-label="Screenshots and recordings">
          <h2>Screenshots and recordings</h2>
          <p className="management-muted">Download anything you want to keep before pausing this session.</p>
          <ul className="session-media-list">
            {media.slice().reverse().map(item => {
              const src = mediaUrl(session.id, item)
              const recording = item.kind === "recording"
              return (
                <li key={item.id} className="session-media-item">
                  <div className="session-media-card">
                    {recording
                      ? <video controls preload="metadata" src={src} />
                      : <button type="button" title="View full size" onClick={() => {
                          setSelected(item)
                          dialog.current?.showModal()
                        }}><img alt={`Screenshot from ${new Date(item.createdAt).toLocaleString()}`} src={src} loading="lazy" /></button>}
                  </div>
                  <a className="session-media-file" href={src} download={"moyai-" + mediaName(item)}
                    title={`Download ${mediaName(item)}`}>
                    <Download size={14} aria-hidden />{fileLabel(item)}
                  </a>
                </li>
              )
            })}
          </ul>
        </section>}
      </div>
      <dialog ref={dialog} aria-label="Screenshot preview" onClose={() => setSelected(undefined)}>
        {selected && <>
          <div className="session-media-preview-bar">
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
