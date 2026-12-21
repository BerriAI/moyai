import type { Automation, AutomationRunProgress } from "@moyai/shared"

export type WorkflowNodeState = "idle" | "done" | "failed" | "current" | "waiting"

const LIVE_SESSION = new Set(["allocating", "running", "waiting_approval", "checkpointing"])

// True when the latest run's goal tracked a different list of steps, so its
// statuses cannot be mapped onto the current workflow by position.
export function progressMismatch(auto: Pick<Automation, "steps">, progress?: AutomationRunProgress): boolean {
  if (!progress?.steps.length) return false
  const key = (text: string) => text.trim().toLowerCase()
  return progress.steps.length !== auto.steps.length
    || progress.titles.length !== auto.steps.length
    || auto.steps.some((step, index) => key(step.title) !== key(progress.titles[index]))
}

// Maps the latest run's goal criteria onto the automation's steps by position.
// The run creates one criterion per step (see workflowPrompt on the server).
export function workflowNodeStates(
  auto: Pick<Automation, "steps" | "lastRunStatus">,
  progress?: AutomationRunProgress,
): WorkflowNodeState[] {
  const idle = auto.steps.map((): WorkflowNodeState => "idle")
  if (!progress || !progress.steps.length || progressMismatch(auto, progress)) {
    // No goal yet: a live run is on the first step.
    if (!progressMismatch(auto, progress) && auto.lastRunStatus === "running" && idle.length) idle[0] = "current"
    return idle
  }
  const states = progress.steps.map((status): WorkflowNodeState =>
    status === "passed" ? "done" : status === "failed" ? "failed" : "idle")
  // The run is at the first step that has not passed. A failed step stays
  // failed and later steps stay unreached until it is reworked.
  const next = states.findIndex((state) => state !== "done")
  const live = progress.goalState === "active" || progress.goalState === "verifying"
    || progress.goalState === "blocked" || LIVE_SESSION.has(progress.sessionStatus)
  const waiting = progress.goalState === "blocked" || progress.sessionStatus === "waiting_approval"
  if (next >= 0 && states[next] === "idle" && live) states[next] = waiting ? "waiting" : "current"
  return states.map((state, index) => next >= 0 && index > next && state !== "failed" ? "idle" : state)
}

export function workflowSummary(
  auto: Pick<Automation, "steps">,
  states: WorkflowNodeState[],
  progress?: AutomationRunProgress,
): string | null {
  if (!progress) return null
  if (progressMismatch(auto, progress)) return "The latest run started before this workflow changed"
  const done = states.filter((state) => state === "done").length
  if (progress.goalState === "done") return "Last run completed every step"
  const waiting = states.indexOf("waiting")
  // Only a human gate is an approval; a run can also block elsewhere on a question.
  if (waiting >= 0) return auto.steps[waiting]?.kind === "approval" ? "Waiting for your approval" : "The run is blocked and needs you"
  if (states.includes("failed")) return "Last run stopped at a failed step"
  if (states.includes("current")) return `Running, ${done} of ${states.length} steps done`
  return done ? `Last run finished ${done} of ${states.length} steps` : null
}

// Node-link layout for the BPMN-style diagram: a start event, one shape per
// step (a diamond for a human gate), an end event, and a "changes requested"
// loop from each gate back to the step before it.
export type WorkflowShape = "start" | "task" | "gateway" | "end"
export interface WorkflowGraphNode {
  key: string
  shape: WorkflowShape
  step?: number
  x: number
  y: number
  w: number
  h: number
  state: WorkflowNodeState
}
export interface WorkflowGraphEdge {
  key: string
  path: string
  label?: string
  labelX?: number
  labelY?: number
  anchor?: "start" | "middle"
  tone: "idle" | "done" | "active" | "loop"
}

// Top-to-bottom so the graph fits beside the editor. Gate titles sit left of
// their diamond; the "changes requested" loop runs up the right-hand side.
export const GRAPH = { pad: 14, gap: 34, cx: 190, task: { w: 236, h: 66 }, gate: 54, event: 30, loopX: 334, width: 460 }

export function workflowGraph(
  auto: Pick<Automation, "steps" | "lastRunStatus">,
  states: WorkflowNodeState[],
  progress?: AutomationRunProgress,
): { nodes: WorkflowGraphNode[]; edges: WorkflowGraphEdge[]; width: number; height: number } {
  const { pad, gap, cx, task, gate, event, loopX, width } = GRAPH
  const started = Boolean(progress) || auto.lastRunStatus === "running" || states.some((state) => state !== "idle")
  const nodes: WorkflowGraphNode[] = []
  let y = pad
  const place = (node: Omit<WorkflowGraphNode, "x" | "y">) => {
    nodes.push({ ...node, x: cx - node.w / 2, y })
    y += node.h + gap
  }
  place({ key: "start", shape: "start", w: event, h: event, state: started ? "done" : "idle" })
  auto.steps.forEach((step, index) => {
    const shape = step.kind === "approval" ? "gateway" : "task"
    const size = shape === "gateway" ? { w: gate, h: gate } : task
    place({ key: `step-${index}`, shape, step: index, ...size, state: states[index] ?? "idle" })
  })
  place({ key: "end", shape: "end", w: event, h: event, state: progress?.goalState === "done" && !progressMismatch(auto, progress) ? "done" : "idle" })
  const height = y - gap + pad

  const reached = (node: WorkflowGraphNode) => node.state !== "idle"
  const edges: WorkflowGraphEdge[] = []
  for (let i = 1; i < nodes.length; i++) {
    const from = nodes[i - 1]
    const to = nodes[i]
    const y1 = from.y + from.h
    const y2 = to.y - 2
    const tone = to.state === "current" || to.state === "waiting" ? "active" : reached(to) ? "done" : "idle"
    edges.push({
      key: `${from.key}-${to.key}`,
      path: `M ${cx} ${y1} L ${cx} ${y2}`,
      tone,
      ...(from.shape === "gateway" ? { label: "Approved", labelX: cx + 10, labelY: (y1 + y2) / 2 + 4, anchor: "start" as const } : {}),
    })
    if (to.shape === "gateway" && from.shape === "task") {
      // Rejection returns to the work the gate reviews.
      const gy = to.y + to.h / 2
      const fy = from.y + from.h / 2
      const gx = cx + to.w / 2
      const fx = from.x + from.w + 2
      edges.push({
        key: `${to.key}-loop`,
        path: `M ${gx} ${gy} L ${loopX - 8} ${gy} Q ${loopX} ${gy} ${loopX} ${gy - 8} L ${loopX} ${fy + 8} Q ${loopX} ${fy} ${loopX - 8} ${fy} L ${fx} ${fy}`,
        label: "Changes requested",
        labelX: loopX + 8,
        labelY: (gy + fy) / 2 + 4,
        anchor: "start",
        tone: "loop",
      })
    }
  }
  return { nodes, edges, width, height }
}

// Everything an edit can change: every setting except the pause switch, run
// bookkeeping, and the webhook secret (the list never returns it). New settings
// count automatically.
export function automationRevision(auto: Automation): string {
  const {
    enabled: _enabled, updatedAt: _updatedAt, createdAt: _createdAt, webhookToken: _webhookToken,
    lastRunAt: _lastRunAt, lastRunSessionId: _lastRunSessionId, lastRunStatus: _lastRunStatus,
    lastRunError: _lastRunError, lastStartError: _lastStartError, ...settings
  } = auto
  return JSON.stringify(Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)))
}

// What Moyai receives when someone asks it to change this automation. The
// session's agent edits it through update_automation, so the graph and the
// run instructions stay the agent's work, not a form we maintain.
export function automationEditPrompt(auto: Pick<Automation, "id" | "name">, request: string): string {
  return `Edit my automation "${auto.name}" (id ${auto.id}).

Requested change:
${request.trim()}

Read it with list_automations, then apply the change with update_automation. Keep the instructions and the workflow steps in sync: pass the full ordered steps list whenever the flow changes, using a "review" step for work a separate agent checks and an "approval" step for each human gate. Summarize what changed when you are done.`
}
