import type { Automation, AutomationRunProgress, AutomationStepKind } from "@moyai/shared"
import { Bot, Check, FlaskConical, Send, Timer, UserCheck, X } from "lucide-react"
import { workflowGraph, workflowNodeStates, workflowSummary, type WorkflowGraphNode, type WorkflowNodeState } from "./automationWorkflow"

const KIND_ICON: Record<AutomationStepKind, typeof Bot> = {
  agent: Bot,
  review: FlaskConical,
  approval: UserCheck,
  action: Send,
}

const KIND_LABEL: Record<AutomationStepKind, string> = {
  agent: "Agent",
  review: "Separate agent",
  approval: "Human gate",
  action: "Action",
}

const STATE_LABEL: Record<WorkflowNodeState, string> = {
  idle: "Not reached",
  done: "Done",
  failed: "Failed",
  current: "In progress",
  waiting: "Waiting for you",
}

function NodeState({ state }: { state: WorkflowNodeState }) {
  if (state === "idle") return null
  return <span className="wf-state" data-state={state}>
    {state === "done" ? <Check size={12} aria-hidden /> : state === "failed" ? <X size={12} aria-hidden />
      : state === "waiting" ? <UserCheck size={12} aria-hidden /> : <Timer size={12} aria-hidden />}
    {STATE_LABEL[state]}
  </span>
}

function GraphNode({ node, automation, triggerLabel }: { node: WorkflowGraphNode; automation: Automation; triggerLabel: string }) {
  const style = { left: node.x, top: node.y, width: node.w, height: node.h }
  if (node.shape === "start" || node.shape === "end") {
    return <div className="wf-event" data-shape={node.shape} data-state={node.state} style={style}>
      <span className="wf-event-label">{node.shape === "start" ? triggerLabel : "Done"}</span>
    </div>
  }
  const step = automation.steps[node.step!]
  const Icon = KIND_ICON[step.kind]
  // Long titles are clamped in the graph; the tooltip and the text list keep them whole.
  const tooltip = step.detail ? `${step.title}\n${step.detail}` : step.title
  if (node.shape === "gateway") {
    return <div className="wf-gateway" data-state={node.state} style={style} title={tooltip}>
      <span className="wf-diamond" aria-hidden><Icon size={18} /></span>
      <span className="wf-gateway-label">
        <strong>{step.title}</strong>
        <NodeState state={node.state} />
      </span>
    </div>
  }
  return <div className="wf-task" data-kind={step.kind} data-state={node.state} style={style} title={tooltip}>
    <span className="wf-task-head">
      <span className="wf-kind"><Icon size={13} aria-hidden />{KIND_LABEL[step.kind]}</span>
      <NodeState state={node.state} />
    </span>
    <strong>{step.title}</strong>
  </div>
}

export function AutomationWorkflow({ automation, progress, triggerLabel, onOpenSession }: {
  automation: Automation
  progress?: AutomationRunProgress
  triggerLabel: string
  onOpenSession: (id: string) => void
}) {
  const states = workflowNodeStates(automation, progress)
  const summary = workflowSummary(automation, states, progress)
  const graph = workflowGraph(automation, states, progress)
  const id = `wf-${automation.id}`
  return <figure className="wf" aria-labelledby={`${id}-caption`}>
    <div className="wf-canvas">
      <div className="wf-stage" style={{ width: graph.width, height: graph.height }} aria-hidden>
        <svg className="wf-edges" width={graph.width} height={graph.height} viewBox={`0 0 ${graph.width} ${graph.height}`}>
          <defs>
            {(["idle", "done", "active", "loop"] as const).map((tone) =>
              <marker key={tone} id={`${id}-arrow-${tone}`} className="wf-arrow" data-tone={tone}
                viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
                <path d="M 0 0 L 8 4 L 0 8 z" />
              </marker>)}
          </defs>
          {graph.edges.map((edge) => <g key={edge.key} className="wf-edge" data-tone={edge.tone}>
            <path d={edge.path} markerEnd={`url(#${id}-arrow-${edge.tone})`} />
            {edge.label && <text x={edge.labelX} y={edge.labelY} textAnchor={edge.anchor ?? "middle"}>{edge.label}</text>}
          </g>)}
        </svg>
        {graph.nodes.map((node) => <GraphNode key={node.key} node={node} automation={automation} triggerLabel={triggerLabel} />)}
      </div>
    </div>
    <ol className="sr-only">
      <li>Starts {triggerLabel.toLowerCase()}</li>
      {automation.steps.map((step, index) =>
        <li key={index}>{KIND_LABEL[step.kind]}: {step.title}. {STATE_LABEL[states[index]]}.{step.kind === "approval" ? " If changes are requested, the run returns to the previous step." : ""}</li>)}
    </ol>
    <figcaption id={`${id}-caption`} className="wf-caption">
      <span>{summary ?? `${automation.steps.length} step workflow`}</span>
      {progress && <button type="button" className="wf-link" onClick={() => onOpenSession(progress.sessionId)}>Open run</button>}
    </figcaption>
  </figure>
}
