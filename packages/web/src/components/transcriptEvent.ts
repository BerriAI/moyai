import type { ComponentType, ReactNode } from "react"
import type { Bot, ComputerMedia, Session } from "@moyai/shared"
import { createSlot } from "../slots"
import type { ArtifactCache } from "./Artifacts"
import type { ArtifactTab } from "./artifactTabs"
import type { OpenFile } from "./SessionActivity"
import type { TranscriptRow } from "./transcriptRows"

/** What a row can read about the conversation it is drawn in. */
export interface TranscriptView {
  session: Session
  sessions: Session[]
  bot?: Bot
  media?: ComputerMedia[]
  running: boolean
  /** The activity that is still going, if any. */
  active?: TranscriptRow
  activeRunId?: string
  followUpRuns?: Array<{ id: string }>
  harnessNames: Map<string, string>
  /** The last reply of each turn that ended without an answer. */
  stopped: Set<string>
  artifactCache: ArtifactCache
  openArtifact?: string
  /** Draws another row, for a row that holds rows of its own. */
  render: (row: TranscriptRow, index: number, rows: TranscriptRow[]) => ReactNode
  onOpenFile: OpenFile
  onOpenTab: (tab: ArtifactTab, opener: HTMLElement) => void
  onOpenArtifact: (id: string) => void
  onSelectSession: (id: string) => void
  onSendNow?: (activeRunId: string, queuedRunId: string) => void
}

export interface EventProps<Row extends TranscriptRow = TranscriptRow> {
  row: Row
  /** Where the row is among the rows drawn with it. */
  index: number
  rows: TranscriptRow[]
  view: TranscriptView
}

/** Draws one kind of transcript row: a message, a notice, or something the agent shared. */
export interface EventSlot<Row extends TranscriptRow = TranscriptRow> {
  id: string
  match: (row: TranscriptRow) => row is Row
  component: ComponentType<EventProps<Row>>
}

export const transcriptEvent = createSlot<EventSlot>("transcript.event")

/** A renderer registered later is more specific than the ones before it, so the newest match draws the row. */
export function eventSlot(row: TranscriptRow): EventSlot | undefined {
  const slots = transcriptEvent.list()
  for (let at = slots.length - 1; at >= 0; at--) if (slots[at].match(row)) return slots[at]
}
