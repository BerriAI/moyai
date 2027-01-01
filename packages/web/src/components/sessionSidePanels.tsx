import type React from "react"
import type { ComputerMedia, PullRequestRef, Session } from "@moyai/shared"
import { createSlot, type SlotEntry } from "../slots"
import { ArtifactPanel } from "./ArtifactPanel"
import { workspaceTab, type ArtifactTab } from "./artifactTabs"
import { PullRequestPanel } from "./PullRequestPanel"
import { SessionMediaPanel } from "./SessionMedia"
import type { SessionTimeline } from "./sessionTimeline"
import { WorkspacePanel } from "./WorkspacePanel"

/** What the session view knows before it decides which panel is open. */
export interface SessionSidePanelState {
  canShowFiles: boolean
  hasSessionItems: boolean
  pullRequests: PullRequestRef[]
}

export interface SessionSidePanelProps {
  session: Session
  timeline: SessionTimeline
  /** False only for a panel that stays mounted while closed. */
  open: boolean
  expanded: boolean
  onExpand: (expanded: boolean) => void
  onClose: () => void
  /** Session view state the built-in panels share with the rest of the view. */
  files: {
    tabs: ArtifactTab[]
    publications: ArtifactTab[]
    active?: ArtifactTab
    startInFiles: boolean
    resumeDisabled: boolean
    onSelectTab: (tab: ArtifactTab) => void
    onAddTab: () => void
    onRemoveTab: (tab: ArtifactTab) => void
    onResume: (tab: ArtifactTab) => void
    onClose: () => void
  }
  pullRequests: PullRequestRef[]
  pullRequest?: PullRequestRef
  onSelectPullRequest: (pr: PullRequestRef) => void
  onOpenPullRequest?: (pr: PullRequestRef) => void
  media: ComputerMedia[]
}

export interface SessionSidePanel extends SlotEntry {
  /** The session view closes the panel when this turns false. */
  available: (state: SessionSidePanelState) => boolean
  /** Keeps the panel mounted while closed; it then gets `open: false` and hides itself. */
  keepMounted?: boolean
  Panel: React.ComponentType<SessionSidePanelProps>
}

/** The panel beside the chat in a session. One is open at a time. */
export const sessionSidePanel = createSlot<SessionSidePanel>("session.sidePanel")

// An open file or preview stays mounted while the panel is closed, so its frame keeps its state.
function FilesPanel({ session, timeline, open, expanded, onExpand, files }: SessionSidePanelProps) {
  return <>
    {files.active && <div className="artifact-panel-slot" hidden={!open}>
      <ArtifactPanel session={session} tabs={files.tabs} publications={files.publications} active={files.active}
        expanded={expanded} onSelect={files.onSelectTab} onAdd={files.onAddTab} onRemove={files.onRemoveTab}
        resumeDisabled={files.resumeDisabled} onExpand={() => onExpand(!expanded)} onClose={files.onClose}
        onResume={files.onResume} />
    </div>}
    {open && !files.active && <WorkspacePanel key={`files-${session.id}-${session.writerEpoch}`} session={session}
      timeline={timeline} expanded={expanded} onExpand={onExpand}
      startInFiles={files.startInFiles} onOpenFile={file => files.onSelectTab(workspaceTab(file))}
      openTabs={files.tabs} onSelectTab={files.onSelectTab}
      onClose={files.onClose} />}
  </>
}

sessionSidePanel.register({
  id: "files",
  available: state => state.canShowFiles,
  keepMounted: true,
  Panel: FilesPanel,
})

sessionSidePanel.register({
  id: "pullRequest",
  available: state => state.pullRequests.length > 0,
  Panel: ({ session, timeline, expanded, onExpand, onClose, pullRequests, pullRequest, onSelectPullRequest }) =>
    <PullRequestPanel key={`pull-request-${session.id}`} sessionId={session.id}
      pullRequests={pullRequests} selected={pullRequest} onSelect={onSelectPullRequest} completedTurn={timeline.completedTurn}
      expanded={expanded} onExpand={onExpand} onClose={onClose} />,
})

sessionSidePanel.register({
  id: "media",
  available: state => state.hasSessionItems,
  Panel: ({ session, expanded, onExpand, onClose, media, onOpenPullRequest }) =>
    <SessionMediaPanel key={`media-${session.id}-${session.writerEpoch}`}
      media={media} session={session} onOpenPullRequest={onOpenPullRequest}
      expanded={expanded} onExpand={onExpand} onClose={onClose} />,
})
