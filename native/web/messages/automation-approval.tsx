import type { PendingToolCall } from "../generated/api"
import { automationTiming } from "../automations/automation-helpers.js"

export function AutomationApprovalDetails({ call }: { call: PendingToolCall }) {
  const proposal = call.automation_approval
  const raw = typeof call.args === "string" ? call.args : JSON.stringify(call.args, null, 2)
  if (!proposal) return <pre>{raw}</pre>
  return <div className="automation-approval">
    <p><strong>{proposal.name}</strong></p>
    <p>{proposal.effect}</p>
    <dl>
      <dt>Schedule</dt><dd>{proposal.schedules.map((schedule, index) => <p key={index}>{automationTiming(schedule)}</p>)}</dd>
      <dt>Destination</dt><dd>This bot's current chat</dd>
      <dt>Instructions</dt><dd className="automation-approval-prompt" tabIndex={0} role="region" aria-label="Scheduled instructions">{proposal.prompt}</dd>
    </dl>
    <details><summary>Technical details</summary><pre tabIndex={0} role="region" aria-label="Exact approval request">{raw}</pre></details>
  </div>
}
