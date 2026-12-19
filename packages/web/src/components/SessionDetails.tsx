import React from "react"
import { ChevronRight, Circle, FileDiff, FolderGit2, Monitor, PanelRight, PauseCircle, SquareMenu } from "lucide-react"
import { canUseSessionGit, type Session } from "@moyai/shared"
import { HarnessLogo } from "./HarnessLogo"
import { SessionGit } from "./SessionGit"
import { sessionStatus } from "./SessionStatus"
import type { useComputer } from "./useComputer"
import "./details.css"

type Computer = ReturnType<typeof useComputer>

/** Icon toggles at the right of the session top bar. */
export function SessionToggles({ details, onDetails, workspace, workspaceButton, onWorkspace, computer, onComputer }: {
  details: boolean; onDetails: () => void
  workspace?: boolean; onWorkspace?: React.MouseEventHandler<HTMLButtonElement>
  workspaceButton?: React.Ref<HTMLButtonElement>
  computer?: Computer
  onComputer?: () => void
}) {
  return <div className="session-toggles" role="group" aria-label="Session panels">
    <button type="button" aria-label="Session details" title="Session details" aria-pressed={details} onClick={onDetails}>
      <SquareMenu size={16} />
    </button>
    {onWorkspace && <button ref={workspaceButton} type="button" aria-label="Files and diff" title="Files and diff" aria-pressed={workspace} onClick={onWorkspace}>
      <PanelRight size={16} />
    </button>}
    {computer?.supported && computer.state?.available && onComputer && <button type="button" aria-label="Computer" title={computer.state.request ? "Computer: action needed" : "Computer"}
      aria-pressed={computer.open} onClick={onComputer}>
      <Monitor size={16} />
      {(computer.state.request || computer.state.recording) && <span className="toggle-dot" data-tone={computer.state.request ? "warning" : "danger"} aria-hidden />}
    </button>}
  </div>
}

export function SessionDetails({ session, sessions, computer, files, filesTruncated, completedTurn, busy, desktopBusy, showGit,
  onComputer, onWorkspace, onCheckpoint, onSelectSession }: {
  session: Session
  sessions: Session[]
  computer: Computer
  files: string[]
  filesTruncated?: boolean
  completedTurn?: string
  busy: boolean
  desktopBusy: boolean
  showGit: boolean
  onComputer: () => void
  onWorkspace: React.MouseEventHandler<HTMLButtonElement>
  onCheckpoint: () => void
  onSelectSession: (id: string) => void
}) {
  const children = sessions
    .filter(item => item.parentSessionId === session.id)
    .sort((a, b) => (b.lastUserMessage?.at ?? b.createdAt).localeCompare(a.lastUserMessage?.at ?? a.createdAt))
  const running = children.filter(child => child.status === "running" || child.status === "waiting_approval").length
  const workspaceReady = Boolean(session.sandboxId) && canUseSessionGit(session.status)
  const desktop = computer.supported && computer.state?.available
  const sandbox = desktop || (showGit && session.sandboxId) || (session.sandboxId && session.status === "idle")
  const git = showGit && (Boolean(session.sandboxId) || files.length > 0)
  // Before a sandbox exists there is nothing to show; an empty card would read as a broken box.
  if (!sandbox && !git && children.length === 0) return null

  return <aside className="session-details" aria-label="Session details">
    {sandbox && <section>
      {desktop && <button type="button" className="details-row" aria-pressed={computer.open} onClick={onComputer}>
        <Monitor size={16} aria-hidden /><span>{computer.state?.request ? "Action needed" : "Computer"}</span>
        {computer.state?.recording && <Circle size={10} className="capture-dot" aria-label="Recording" />}
        <ChevronRight size={16} className="details-trail" aria-hidden />
      </button>}
      {showGit && session.sandboxId && <button type="button" className="details-row" disabled={!workspaceReady} onClick={onWorkspace}
        title={workspaceReady ? "Browse the workspace files and diff" : "The workspace is not ready"}>
        <FolderGit2 size={16} aria-hidden /><span>Files</span>
        <ChevronRight size={16} className="details-trail" aria-hidden />
      </button>}
      {session.sandboxId && session.status === "idle" && <button type="button" className="details-row" disabled={desktopBusy || busy}
        title={computer.open ? "Close Computer before pausing" : "Save the workspace and release the sandbox"} onClick={onCheckpoint}>
        <PauseCircle size={16} aria-hidden /><span>Pause sandbox</span>
      </button>}
    </section>}
    {git && <section>
      <SessionGit session={session} completedTurn={completedTurn} busy={busy || desktopBusy} />
      {files.length > 0 && <button type="button" className="details-row" disabled={!workspaceReady} onClick={onWorkspace}>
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
