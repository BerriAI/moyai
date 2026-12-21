import assert from "node:assert/strict"
import test from "node:test"
import type { AutomationRunProgress, AutomationStep } from "@moyai/shared"
import { automationEditPrompt, automationRevision, progressMismatch, workflowGraph, workflowNodeStates, workflowSummary } from "../src/components/automationWorkflow"

const steps: AutomationStep[] = [
  { title: "Implement", kind: "agent" },
  { title: "Test", kind: "review" },
  { title: "Approve", kind: "approval" },
  { title: "Open MR", kind: "action" },
]
const progress = (patch: Partial<AutomationRunProgress>): AutomationRunProgress => ({
  sessionId: "s1", sessionStatus: "idle", goalState: "active", steps: ["pending", "pending", "pending", "pending"],
  titles: steps.map((step) => step.title), note: "", ...patch,
})

test("shows a blocked run waiting at its approval gate", () => {
  const p = progress({ goalState: "blocked", steps: ["passed", "passed", "pending", "pending"] })
  const states = workflowNodeStates({ steps, lastRunStatus: "running" }, p)
  assert.deepEqual(states, ["done", "done", "waiting", "idle"])
  assert.equal(workflowSummary({ steps }, states, p), "Waiting for your approval")
})

test("marks the next step current while the run works and failed steps as failed", () => {
  const running = workflowNodeStates({ steps, lastRunStatus: "running" }, progress({ sessionStatus: "running", steps: ["passed", "pending", "pending", "pending"] }))
  assert.deepEqual(running, ["done", "current", "idle", "idle"])
  const failed = workflowNodeStates({ steps, lastRunStatus: "failed" }, progress({ goalState: "expired", steps: ["passed", "failed", "pending", "pending"] }))
  assert.deepEqual(failed, ["done", "failed", "idle", "idle"])
  // A failed review keeps the run there; later steps are not reached yet.
  const reworking = workflowNodeStates({ steps, lastRunStatus: "running" }, progress({ steps: ["passed", "failed", "pending", "pending"] }))
  assert.deepEqual(reworking, ["done", "failed", "idle", "idle"])
})

test("ignores progress from a run that tracked different steps of the same length", () => {
  const renamed = progress({ goalState: "blocked", steps: ["passed", "passed", "pending", "pending"], titles: ["Implement", "Lint", "Approve", "Open MR"] })
  assert.equal(progressMismatch({ steps }, renamed), true)
  assert.deepEqual(workflowNodeStates({ steps, lastRunStatus: "running" }, renamed), ["idle", "idle", "idle", "idle"])
  assert.equal(workflowSummary({ steps }, ["idle", "idle", "idle", "idle"], renamed), "The latest run started before this workflow changed")
  assert.equal(progressMismatch({ steps }, progress({ titles: [" implement", "TEST", "Approve", "Open MR"] })), false)
})

test("falls back to the run status when the run has not created its goal", () => {
  assert.deepEqual(workflowNodeStates({ steps, lastRunStatus: "running" }), ["current", "idle", "idle", "idle"])
  assert.deepEqual(workflowNodeStates({ steps, lastRunStatus: "succeeded" }, progress({ steps: [] })), ["idle", "idle", "idle", "idle"])
  assert.equal(workflowSummary({ steps }, ["idle"], undefined), null)
})

test("lays out a BPMN-style graph with a gateway and a changes-requested loop", () => {
  const states = workflowNodeStates({ steps, lastRunStatus: "running" }, progress({ goalState: "blocked", steps: ["passed", "passed", "pending", "pending"] }))
  const graph = workflowGraph({ steps, lastRunStatus: "running" }, states, progress({ goalState: "blocked" }))
  assert.deepEqual(graph.nodes.map((node) => node.shape), ["start", "task", "task", "gateway", "task", "end"])
  assert.ok(graph.nodes.every((node, index) => index === 0 || node.y > graph.nodes[index - 1].y + graph.nodes[index - 1].h))
  const loop = graph.edges.find((edge) => edge.tone === "loop")
  assert.equal(loop?.label, "Changes requested")
  assert.equal(graph.edges.find((edge) => edge.label === "Approved")?.key, "step-2-step-3")
  assert.equal(graph.edges.find((edge) => edge.key === "step-1-step-2")?.tone, "active")
  assert.equal(graph.edges.find((edge) => edge.key === "step-0-step-1")?.tone, "done")
  assert.ok(graph.height >= graph.nodes.at(-1)!.y + graph.nodes.at(-1)!.h)
  assert.equal(workflowSummary({ steps }, states, progress({ steps: ["passed", "pending"], titles: ["Implement", "Test"] })), "The latest run started before this workflow changed")
})

test("a run blocked away from a gate is not called an approval", () => {
  const p = progress({ goalState: "blocked", steps: ["passed", "pending", "pending", "pending"] })
  const states = workflowNodeStates({ steps, lastRunStatus: "running" }, p)
  assert.deepEqual(states, ["done", "waiting", "idle", "idle"])
  assert.equal(workflowSummary({ steps }, states, p), "The run is blocked and needs you")
})

test("a completed run of an older workflow does not complete the current graph", () => {
  const p = progress({ goalState: "done", steps: ["passed", "passed"], titles: ["Implement", "Test"] })
  const graph = workflowGraph({ steps, lastRunStatus: "succeeded" }, workflowNodeStates({ steps, lastRunStatus: "succeeded" }, p), p)
  assert.equal(graph.nodes.at(-1)?.state, "idle")
})

test("draws no loop without a human gate", () => {
  const plain: AutomationStep[] = [{ title: "Upgrade", kind: "agent" }, { title: "Open PR", kind: "action" }]
  const graph = workflowGraph({ steps: plain, lastRunStatus: null }, workflowNodeStates({ steps: plain, lastRunStatus: null }))
  assert.equal(graph.edges.some((edge) => edge.tone === "loop"), false)
  assert.ok(graph.edges.every((edge) => edge.tone === "idle"))
})

test("the edit prompt names the automation and the tool that applies the change", () => {
  const prompt = automationEditPrompt({ id: "auto-1", name: "Ticket to MR" }, "  add a security review  ")
  assert.match(prompt, /"Ticket to MR" \(id auto-1\)/)
  assert.match(prompt, /Requested change:\nadd a security review\n/)
  assert.match(prompt, /update_automation/)
})

test("an edit counts any saved setting except the pause switch and run bookkeeping", () => {
  const base = {
    id: "auto-1", name: "Ticket to MR", ownerId: "u", botId: null, triggerType: "webhook", cronExpression: null, timezone: "UTC",
    webhookProvider: "webhook", triggerFilter: null, webhookToken: null, prompt: "Fix it", steps, harnessId: "claude-code",
    blueprintId: "portable-default", maxConcurrency: 1, enabled: true, lastRunAt: null, lastRunSessionId: null, lastRunStatus: null,
    lastRunError: null, lastStartError: null, createdAt: "t0", updatedAt: "t0",
  } as unknown as Parameters<typeof automationRevision>[0]
  const before = automationRevision(base)
  assert.equal(automationRevision({ ...base, enabled: false, updatedAt: "t1", lastRunStatus: "running" }), before)
  for (const patch of [{ maxConcurrency: 2 }, { triggerFilter: { labels: ["bug"] } }, { name: "Renamed" }, { steps: [] }]) {
    assert.notEqual(automationRevision({ ...base, ...patch } as typeof base), before, JSON.stringify(patch))
  }
})
