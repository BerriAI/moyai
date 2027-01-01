import type { ComponentType } from "react"
import { createSlot } from "../slots"
import type { ToolStep } from "./sessionTimeline"

export type OpenFile = (file: string, opener: HTMLElement) => void

export interface ToolProps { step: ToolStep; running: boolean; onOpenFile?: OpenFile }

/** Draws one kind of tool call: its line in the activity, and what the line opens to. */
export interface ToolSlot {
  id: string
  match: (step: ToolStep) => boolean
  /** What a group of these calls is counted in, as in "2 searches". */
  noun: [one: string, many: string]
  /** `live` while the call is still running. */
  title: (step: ToolStep, live: boolean) => { label: string; subject?: string }
  /** Whether the call's line opens to anything. A call with nothing to show is drawn as the line alone. */
  hasBody: (step: ToolStep) => boolean
  component: ComponentType<ToolProps>
}

export const transcriptTool = createSlot<ToolSlot>("transcript.tool")

/**
 * A renderer registered later is more specific than the ones before it, so the newest match draws the call.
 * The built-in ones start with a renderer that matches every call, so there is always one.
 */
export function toolSlot(step: ToolStep): ToolSlot {
  const slots = transcriptTool.list()
  for (let at = slots.length - 1; at >= 0; at--) if (slots[at].match(step)) return slots[at]
  throw new Error(`${transcriptTool.name} has no renderer for "${step.name}"`)
}
