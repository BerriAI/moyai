import React from "react"
import { Check, ChevronRight, Circle, FileDiff, FolderGit2, GitPullRequest, Monitor, PanelRight, PauseCircle, SquareMenu } from "lucide-react"
import { canUseSessionGit, type PullRequestRef, type Session } from "@moyai/shared"
import { HarnessLogo } from "./HarnessLogo"
import { changeNumber, shippedVerdict } from "./pullRequestState"
import { SessionGit } from "./SessionGit"
import { sessionStatus } from "./SessionStatus"
import type { useComputer } from "./useComputer"
import "./details.css"

type Computer = ReturnType<typeof useComputer>

// The card, its toggle and the chat layout must agree on whether there are any rows.
export function sessionDetailRows(session: Session, sessions: Session[], computer: Computer, files: string[]) {
  const children = session.isBotChat ? [] : sessions.filter(item => item.parentSessionId === session.id)
    .sort((a, b) => (b.lastUserMessage?.at ?? b.createdAt).localeCompare(a.lastUserMessage?.at ?? a.createdAt))
  const desktop = computer.supported && computer.state?.available
  const showWorkspace = !session.isBotChat || session.botPersonalTools === true
  const workspace = showWorkspace && Boolean(session.sandboxId)
  const workspaceReady = workspace && canUseSessionGit(session.status)
  const pause = Boolean(session.sandboxId) && session.status === "idle"
  const changes = showWorkspace && files.length > 0
  // A paused session has no sandbox rows left, and whether its pull requests merged is the thing to come back for.
  const shipped = shippedVerdict(session.pullRequests)
  if (!desktop && !workspace && !pause && !changes && !children.length && !shipped) return null
  return { children, desktop, workspace, workspaceReady, pause, changes, shipped }
}

type DetailRows = NonNullable<ReturnType<typeof sessionDetailRows>>

/** A phone reaches artifacts and pull requests through the card, so it can open with none of its usual rows. */
export const noDetailRows: DetailRows = { children: [], desktop: undefined, workspace: false, workspaceReady: false, pause: false, changes: false, shipped: undefined }

export function DetailsLink({ icon, label, value, onClick }: { icon: React.ReactNode; label: string; value?: React.ReactNode; onClick: () => void }) {
  return <button type="button" className="details-row" onClick={onClick}>
    {icon}<span>{label}</span>{value !== undefined && <span className="details-value">{value}</span>}
    <ChevronRight size={16} className={value === undefined ? "details-trail" : undefined} aria-hidden />
  </button>
}

/** Icon toggles at the right of the session top bar. */
export function SessionToggles({ rows, details, onDetails, filesOpen, workspaceButton, onWorkspace, computer, onComputer, phone }: {
  rows: DetailRows
  /** Only the details toggle: the card opens the other panels. */
  phone: boolean
  details: boolean; onDetails: () => void
  filesOpen: boolean; onWorkspace: React.MouseEventHandler<HTMLButtonElement>
  computer: Computer
  onComputer: () => void
  workspaceButton: React.Ref<HTMLButtonElement>
}) {
  const recorded = !rows.workspaceReady && rows.changes
  const filesDisabled = !rows.workspaceReady && !rows.changes
  const filesLabel = recorded ? "Changed files" : "Files and diff"
  const { request, recording, controlled } = computer.state ?? {}
  const paused = request || controlled
  const recordingStatus = recording && (paused ? "Recording paused" : "Recording")
  const computerLabel = ["Computer", request && "action needed", recordingStatus].filter(Boolean).join(", ")
  return <div className="session-toggles" role="group" aria-label="Session panels">
    <button type="button" aria-label="Session details" title="Session details" aria-pressed={details} onClick={onDetails}>
      <SquareMenu size={phone ? 20 : 16} />
      {phone && request && <span className="toggle-dot" aria-hidden />}
    </button>
    {!phone && (rows.workspace || rows.changes) && <button ref={workspaceButton} type="button" aria-label={filesLabel} title={filesDisabled ? "The workspace is not ready" : filesLabel}
      disabled={filesDisabled} aria-pressed={filesOpen} onClick={onWorkspace}>
      {recorded ? <FileDiff size={16} /> : <PanelRight size={16} />}
    </button>}
    {!phone && rows.desktop && <button type="button" aria-label={computerLabel} title={computerLabel}
      aria-pressed={computer.open} onClick={onComputer}>
      <Monitor size={16} />
      {recording && <span className="toggle-recording" aria-hidden>{paused ? "Paused" : "REC"}</span>}
      {request && <span className="toggle-dot" aria-hidden />}
    </button>}
    {rows.desktop && <span className="sr-only" role="status">{recordingStatus}</span>}
  </div>
}

export function SessionDetails({ session, rows, computer, files, filesTruncated, completedTurn, busy, desktopBusy,
  onComputer, onWorkspace, onCheckpoint, onSelectSession, onOpenPullRequest, onOpenPullRequests, links }: {
  session: Session
  rows: DetailRows
  computer: Computer
  files: string[]
  filesTruncated?: boolean
  completedTurn?: string
  busy: boolean
  desktopBusy: boolean
  onComputer: () => void
  onWorkspace: React.MouseEventHandler<HTMLButtonElement>
  onCheckpoint: () => void
  onSelectSession: (id: string) => void
  onOpenPullRequest?: (pr: PullRequestRef) => void
  /** Opens the pull request panel from the verdict row. Without it the row only reports. */
  onOpenPullRequests?: () => void
  /** Panels that have their own top bar button when there is room for one. */
  links?: React.ReactNode
}) {
  const { children, desktop, workspace, workspaceReady, pause, changes, shipped } = rows
  const only = session.pullRequests?.length === 1 ? session.pullRequests[0] : undefined
  const running = children.filter(child => child.status === "running" || child.status === "waiting_approval").length
  return <aside className="session-details" aria-label="Session details">
    {links && <section>{links}</section>}
    {(desktop || workspace || pause) && <section>
      {desktop && <button type="button" className="details-row" aria-pressed={computer.open} onClick={onComputer}>
        <Monitor size={16} aria-hidden /><span>{computer.state?.request ? "Action needed" : "Computer"}</span>
        {computer.state?.recording && <Circle size={10} className="capture-dot" aria-label="Recording" />}
        <ChevronRight size={16} className="details-trail" aria-hidden />
      </button>}
      {workspace && <button type="button" className="details-row" disabled={!workspaceReady} onClick={onWorkspace}
        title={workspaceReady ? "Browse the workspace files and diff" : "The workspace is not ready"}>
        <FolderGit2 size={16} aria-hidden /><span>Files</span>
        <ChevronRight size={16} className="details-trail" aria-hidden />
      </button>}
      {pause && <button type="button" className="details-row" disabled={desktopBusy || busy}
        title={computer.open ? "Close Computer before pausing" : "Save the workspace and release the sandbox"} onClick={onCheckpoint}>
        <PauseCircle size={16} aria-hidden /><span>Pause sandbox</span>
      </button>}
    </section>}
    {(workspace || changes || shipped) && <section>
      {(workspace || changes) && <SessionGit session={session} completedTurn={completedTurn} busy={busy || desktopBusy}
        onOpenPullRequest={onOpenPullRequest} />}
      {shipped && <button type="button" className="details-row" data-shipped={shipped.shipped || undefined} disabled={!onOpenPullRequests}
        title={`${shipped.merged} of ${shipped.total} pull requests merged`} onClick={onOpenPullRequests}>
        {shipped.shipped ? <Check size={16} aria-hidden /> : <GitPullRequest size={16} aria-hidden />}
        <span>{only ? `Pull request ${changeNumber(only.repository, only.prNumber)}` : "Pull requests"}</span>
        <span className="details-value">{shipped.words}</span>
      </button>}
      {changes && <button type="button" className="details-row" onClick={onWorkspace}>
        <FileDiff size={16} aria-hidden /><span>Changes</span>
        <span className="details-value">{files.length}{filesTruncated && "+"} {files.length === 1 && !filesTruncated ? "file" : "files"}</span>
      </button>}
    </section>}
    {children.length > 0 && <section aria-label="Child sessions">
      <h3>Child sessions{running > 0 && ` · ${running} running`}</h3>
      <ul>
        {children.map(child => <li key={child.id}>
          <button type="button" className="details-row" title={`${child.title} · ${sessionStatus[child.status]}`} onClick={() => onSelectSession(child.id)}>
            <span className="details-harness" data-status={child.status}><HarnessLogo harnessId={child.harnessId} size={16} /></span>
            <span className="details-title">{child.title}</span>
            <span className="details-value">{sessionStatus[child.status]}</span>
          </button>
        </li>)}
      </ul>
    </section>}
  </aside>
}
