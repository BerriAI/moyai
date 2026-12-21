import type { Automation, AutomationRunProgress } from "@moyai/shared"

export type WorkflowNodeState = "idle" | "done" | "failed" | "current" | "waiting"

const LIVE_SESSION = new Set(["allocating", "running", "waiting_approval", "checkpointing"])

// Maps the latest run's goal criteria onto the automation's steps by position.
// The run creates one criterion per step (see workflowPrompt on the server).
export function workflowNodeStates(
  auto: Pick<Automation, "steps" | "lastRunStatus">,
  progress?: AutomationRunProgress,
): WorkflowNodeState[] {
  const idle = auto.steps.map((): WorkflowNodeState => "idle")
  if (!progress || progress.steps.length !== auto.steps.length) {
    // No goal yet: a live run is on the first step.
    if (auto.lastRunStatus === "running" && idle.length) idle[0] = "current"
    return idle
  }
  const states = progress.steps.map((status): WorkflowNodeState =>
    status === "passed" ? "done" : status === "failed" ? "failed" : "idle")
  const next = states.indexOf("idle")
  const live = progress.goalState === "active" || progress.goalState === "verifying"
    || progress.goalState === "blocked" || LIVE_SESSION.has(progress.sessionStatus)
  const waiting = progress.goalState === "blocked" || progress.sessionStatus === "waiting_approval"
  if (next >= 0 && live) states[next] = waiting ? "waiting" : "current"
  return states
}

export function workflowSummary(states: WorkflowNodeState[], progress?: AutomationRunProgress): string | null {
  if (!progress) return null
  const done = states.filter((state) => state === "done").length
  if (progress.goalState === "done") return "Last run completed every step"
  if (states.includes("waiting")) return "Waiting for your approval"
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
  tone: "idle" | "done" | "active" | "loop"
}

export const GRAPH = { pad: 8, gap: 44, task: { w: 160, h: 68 }, gate: 52, event: 30, loopDrop: 54 }

export function workflowGraph(
  auto: Pick<Automation, "steps" | "lastRunStatus">,
  states: WorkflowNodeState[],
  progress?: AutomationRunProgress,
): { nodes: WorkflowGraphNode[]; edges: WorkflowGraphEdge[]; width: number; height: number } {
  const { pad, gap, task, gate, event, loopDrop } = GRAPH
  // A gate's title sits above its diamond, so leave room for it.
  const mid = auto.steps.some((step) => step.kind === "approval") ? 82 : task.h / 2 + 2
  const started = Boolean(progress) || auto.lastRunStatus === "running" || states.some((state) => state !== "idle")
  const nodes: WorkflowGraphNode[] = []
  let x = pad
  const place = (node: Omit<WorkflowGraphNode, "x" | "y">) => {
    nodes.push({ ...node, x, y: mid - node.h / 2 })
    // The "Approved" label rides the edge out of a gate.
    x += node.w + (node.shape === "gateway" ? gap + 28 : gap)
  }
  place({ key: "start", shape: "start", w: event, h: event, state: started ? "done" : "idle" })
  auto.steps.forEach((step, index) => {
    const shape = step.kind === "approval" ? "gateway" : "task"
    const size = shape === "gateway" ? { w: gate, h: gate } : task
    place({ key: `step-${index}`, shape, step: index, ...size, state: states[index] ?? "idle" })
  })
  place({ key: "end", shape: "end", w: event, h: event, state: progress?.goalState === "done" ? "done" : "idle" })
  const width = x - gap + pad

  const reached = (node: WorkflowGraphNode) => node.state !== "idle"
  const edges: WorkflowGraphEdge[] = []
  for (let i = 1; i < nodes.length; i++) {
    const from = nodes[i - 1]
    const to = nodes[i]
    const x1 = from.x + from.w
    const x2 = to.x - 2
    const tone = to.state === "current" || to.state === "waiting" ? "active" : reached(to) ? "done" : "idle"
    edges.push({
      key: `${from.key}-${to.key}`,
      path: `M ${x1} ${mid} L ${x2} ${mid}`,
      tone,
      ...(from.shape === "gateway" ? { label: "Approved", labelX: (x1 + x2) / 2, labelY: mid - 10 } : {}),
    })
    if (to.shape === "gateway" && from.shape === "task") {
      // Rejection returns to the work the gate reviews.
      const gx = to.x + to.w / 2
      const fx = from.x + from.w / 2
      const top = mid + to.h / 2
      const bottom = mid + loopDrop
      edges.push({
        key: `${to.key}-loop`,
        path: `M ${gx} ${top} L ${gx} ${bottom - 8} Q ${gx} ${bottom} ${gx - 8} ${bottom} L ${fx + 8} ${bottom} Q ${fx} ${bottom} ${fx} ${bottom - 8} L ${fx} ${mid + from.h / 2 + 2}`,
        label: "Changes requested",
        labelX: (gx + fx) / 2,
        labelY: bottom + 16,
        tone: "loop",
      })
    }
  }
  const hasLoop = edges.some((edge) => edge.tone === "loop")
  return { nodes, edges, width, height: hasLoop ? mid + loopDrop + 28 : mid + task.h / 2 + 34 }
}
