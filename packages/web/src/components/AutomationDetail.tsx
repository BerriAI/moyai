import React from "react"
import type { Automation, AutomationRunProgress, Bot } from "@moyai/shared"
import { ArrowLeft, Check, ExternalLink, Loader2, MessageSquare, Pause, Play, Sparkles, Workflow } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, ApiError } from "../v2-api"
import { AutomationWorkflow } from "./AutomationWorkflow"
import { automationEditPrompt } from "./automationWorkflow"
import { errorMessage } from "./ManagementUI"

type EditState =
  | { phase: "idle" }
  | { phase: "sending"; request: string }
  | { phase: "editing"; request: string; sessionId: string; baseline: string; waiting?: boolean; ended?: boolean }
  | { phase: "updated" | "unchanged"; request: string; sessionId: string }

const EDIT_POLL_MS = 4000

const EDIT_STATUS: Record<EditState["phase"], string> = {
  idle: "",
  sending: "Starting Moyai",
  editing: "Moyai is editing the workflow",
  updated: "Automation updated",
  unchanged: "Moyai finished without changing the automation. Open the session to see what it said.",
}

// Everything an edit can change. Pause and Resume only touch enabled, so they
// never count as the requested edit.
function automationRevision(auto: Automation): string {
  const { name, prompt, steps, triggerType, cronExpression, timezone, botId, webhookProvider } = auto
  return JSON.stringify([name, prompt, steps, triggerType, cronExpression, timezone, botId, webhookProvider])
}

export function AutomationDetail({ automation, progress, bot, scheduleLabel, timezone, busy, onBack, onRun, onToggle, onOpenSession, onRefresh }: {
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
  /** Reloads the automation list; resolves false when the request failed. */
  onRefresh: () => Promise<boolean>
}) {
  const [request, setRequest] = React.useState("")
  const [edit, setEdit] = React.useState<EditState>({ phase: "idle" })
  const [error, setError] = React.useState("")
  const hasSteps = automation.steps.length > 0
  const working = edit.phase === "sending" || edit.phase === "editing"
  const revision = automationRevision(automation)
  const editSession = edit.phase === "editing" && !edit.ended ? edit.sessionId : null

  // While Moyai works in its own session, refresh the automation so the graph
  // redraws as it saves, and follow that session until its turn ends. A turn
  // waiting for approval is paused, not over, so the form stays locked.
  React.useEffect(() => {
    if (!editSession) return
    let cancelled = false
    const poll = async () => {
      const [lookup, refreshed] = await Promise.allSettled([api.getSession(editSession, true), onRefresh()])
      if (cancelled) return
      const loaded = refreshed.status === "fulfilled" && refreshed.value
      let waiting = false
      let over = false
      if (lookup.status === "fulfilled") {
        const { session, runs } = lookup.value
        waiting = session.status === "waiting_approval" || runs.some((run) => run.status === "waiting_approval")
        over = !waiting && !runs.length && session.status !== "running" && session.status !== "allocating"
      } else {
        // The session is gone or no longer visible; nothing more will happen there.
        over = lookup.reason instanceof ApiError && (lookup.reason.status === 404 || lookup.reason.status === 403)
      }
      // Only judge the result against a list that actually reloaded.
      setEdit((current) => current.phase === "editing" && current.sessionId === editSession
        ? { ...current, waiting, ended: over && loaded } : current)
    }
    const timer = setInterval(() => { void poll() }, EDIT_POLL_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [editSession, onRefresh])

  // The turn is over: report whether it changed the automation.
  React.useEffect(() => {
    if (edit.phase !== "editing" || !edit.ended) return
    setEdit({ phase: revision !== edit.baseline ? "updated" : "unchanged", request: edit.request, sessionId: edit.sessionId })
  }, [edit, revision])

  async function send(event: React.FormEvent) {
    event.preventDefault()
    const text = request.trim()
    if (!text || working) return
    setEdit({ phase: "sending", request: text })
    setError("")
    try {
      const { session } = await api.createSession({
        title: `Edit automation: ${automation.name}`.slice(0, 200),
        prompt: automationEditPrompt(automation, text),
      })
      setRequest("")
      setEdit({ phase: "editing", request: text, sessionId: session.id, baseline: revision })
    } catch (cause) {
      setError(errorMessage(cause))
      setEdit({ phase: "idle" })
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

    <div className="automation-detail-body">
      <div className="automation-detail-main">
        {hasSteps
          ? <AutomationWorkflow automation={automation} progress={progress} triggerLabel={scheduleLabel} onOpenSession={onOpenSession} />
          : <div className="automation-detail-empty">
            <Workflow size={20} aria-hidden />
            <div>
              <strong>No workflow steps yet</strong>
              <p>This automation runs its instructions as one step. Describe the stages and gates and Moyai will draw the graph.</p>
            </div>
          </div>}
        <section className="automation-instructions">
          <h3>Instructions for each run</h3>
          <p>{automation.prompt}</p>
        </section>
      </div>

      <aside className="automation-edit" aria-labelledby="automation-edit-title">
        <h3 id="automation-edit-title"><Sparkles size={15} aria-hidden />Edit with Moyai</h3>
        <p className="automation-edit-hint">Say what should change. Moyai edits the workflow and the graph updates here.</p>
        {edit.phase !== "idle" && <div className="automation-edit-log" role="status" aria-live="polite">
          <p className="automation-edit-request">{edit.request}</p>
          <p className="automation-edit-status" data-phase={edit.phase}>
            {edit.phase === "updated" ? <Check size={14} aria-hidden />
              : edit.phase === "unchanged" || (edit.phase === "editing" && edit.waiting) ? <MessageSquare size={14} aria-hidden />
              : <Loader2 size={14} className="spinning" aria-hidden />}
            {edit.phase === "editing" && edit.waiting ? "Moyai is waiting for you in its session" : EDIT_STATUS[edit.phase]}
          </p>
          {"sessionId" in edit && <button type="button" className="wf-link" onClick={() => onOpenSession(edit.sessionId)}>Open session</button>}
        </div>}
        <form onSubmit={(event) => void send(event)}>
          <label className="sr-only" htmlFor="automation-edit-request">Change to make</label>
          <textarea id="automation-edit-request" rows={5} value={request} disabled={working}
            placeholder={hasSteps ? "Add a security review before the approval, and post the MR link to #platform" : "Implement the ticket, test it in a separate agent, wait for my approval, then open the MR"}
            onChange={(event) => setRequest(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void send(event) }} />
          <Button type="submit" size="sm" disabled={!request.trim() || working}>
            {edit.phase === "sending" ? <Loader2 className="spinning" /> : <Sparkles />}Send to Moyai
          </Button>
        </form>
        {error && <p className="automation-error-note" role="alert">{error}</p>}
      </aside>
    </div>
  </div>
}
