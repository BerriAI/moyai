import type React from "react"
import type { ComputerMedia, PullRequestRef, Session } from "@moyai/shared"
import { createSlot, type SlotEntry } from "../slots"
import type { ArtifactTab } from "./artifactTabs"
import type { SessionTimeline } from "./sessionTimeline"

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
  /** Names a row in the session details card that opens the panel. The built-in panels have their own openers and leave this out. */
  title?: string
  /** The session view closes the panel when this turns false. */
  available: (state: SessionSidePanelState) => boolean
  /** Keeps the panel mounted while closed; it then gets `open: false` and hides itself. */
  keepMounted?: boolean
  Panel: React.ComponentType<SessionSidePanelProps>
}

/** The panel beside the chat in a session. One is open at a time. */
export const sessionSidePanel = createSlot<SessionSidePanel>("session.sidePanel")
