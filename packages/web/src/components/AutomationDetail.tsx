import React from "react"
import type { Automation, AutomationRunProgress, Bot } from "@moyai/shared"
import { ArrowLeft, ExternalLink, Loader2, Pause, Play, Sparkles, Workflow } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { AutomationWorkflow } from "./AutomationWorkflow"
import { errorMessage } from "./ManagementUI"

// What Moyai receives when someone asks it to change this automation. The
// session's agent edits it through update_automation, so the graph and the
// run instructions stay the agent's work, not a form we maintain.
export function automationEditPrompt(auto: Pick<Automation, "id" | "name">, request: string): string {
  return `Edit my automation "${auto.name}" (id ${auto.id}).

Requested change:
${request.trim()}

Read it with list_automations, then apply the change with update_automation. Keep the instructions and the workflow steps in sync: pass the full ordered steps list whenever the flow changes, using a "review" step for work a separate agent checks and an "approval" step for each human gate. Summarize what changed when you are done.`
}

export function AutomationDetail({ automation, progress, bot, scheduleLabel, timezone, busy, onBack, onRun, onToggle, onOpenSession }: {
  automation: Automation
  progress?: AutomationRunProgress
  bot?: Bot
  scheduleLabel: string
  timezone: string
  busy?: "run" | "toggle" | "delete" | "cancel_wake"
  onBack: () => void
  onRun: () => void
  onToggle: () => void
  onOpenSession: (id: string) => void
}) {
  const [request, setRequest] = React.useState("")
  const [sending, setSending] = React.useState(false)
  const [error, setError] = React.useState("")
  const hasSteps = automation.steps.length > 0

  async function send(event: React.FormEvent) {
    event.preventDefault()
    if (!request.trim() || sending) return
    setSending(true)
    setError("")
    try {
      const { session } = await api.createSession({
        title: `Edit automation: ${automation.name}`.slice(0, 200),
        prompt: automationEditPrompt(automation, request),
      })
      onOpenSession(session.id)
    } catch (cause) {
      setError(errorMessage(cause))
      setSending(false)
    }
  }

  return <div className="automation-detail">
    <button type="button" className="automation-back" onClick={onBack}><ArrowLeft size={15} aria-hidden />Automations</button>
    <header className="automation-detail-head">
      <div>
        <h2>{automation.name}</h2>
        <p>{[scheduleLabel, automation.triggerType === "cron" ? timezone : null, bot?.name, automation.enabled ? null : "Paused"].filter(Boolean).join(", ")}</p>
      </div>
      <div className="management-actions">
        {automation.lastRunSessionId && <Button variant="ghost" size="sm" onClick={() => onOpenSession(automation.lastRunSessionId!)}>
          <ExternalLink />Last run
        </Button>}
        <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={onToggle}>
          {busy === "toggle" ? <Loader2 className="spinning" /> : automation.enabled ? <Pause /> : <Play />}{automation.enabled ? "Pause" : "Resume"}
        </Button>
        <Button size="sm" disabled={Boolean(busy)} onClick={onRun}>
          {busy === "run" ? <Loader2 className="spinning" /> : <Play />}Run now
        </Button>
      </div>
    </header>

    {hasSteps
      ? <AutomationWorkflow automation={automation} progress={progress} triggerLabel={scheduleLabel} onOpenSession={onOpenSession} />
      : <div className="automation-detail-empty">
        <Workflow size={20} aria-hidden />
        <div>
          <strong>No workflow steps yet</strong>
          <p>This automation runs its instructions as one step. Describe the stages and gates below and Moyai will draw the graph.</p>
        </div>
      </div>}

    <form className="automation-edit" onSubmit={(event) => void send(event)}>
      <label htmlFor="automation-edit-request">Edit with Moyai</label>
      <textarea id="automation-edit-request" rows={3} value={request} disabled={sending}
        placeholder={hasSteps ? "Add a security review before the approval, and post the MR link to #platform" : "Implement the ticket, test it in a separate agent, wait for my approval, then open the MR"}
        onChange={(event) => setRequest(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void send(event) }} />
      <div className="automation-edit-foot">
        <span>Opens a session where Moyai updates this automation.</span>
        <Button type="submit" size="sm" disabled={!request.trim() || sending}>
          {sending ? <Loader2 className="spinning" /> : <Sparkles />}Send to Moyai
        </Button>
      </div>
      {error && <p className="automation-error-note" role="alert">{error}</p>}
    </form>

    <section className="automation-instructions">
      <h3>Instructions for each run</h3>
      <p>{automation.prompt}</p>
    </section>
  </div>
}
