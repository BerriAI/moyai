import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Textarea } from "@/components/ui/textarea"
import { ApiError, csrfToken } from "../api"
import { resolveEffect, type EffectResolution, type SessionEffect } from "../generated/api"
import { toolLabel } from "./turn-progress"
import "./effect-review.css"

export function EffectReview({ effect, active, canReview, onDone, onDenied }: {
  effect: SessionEffect; active: boolean; canReview: boolean; onDone: () => Promise<void>; onDenied: () => void
}) {
  const [open, setOpen] = useState(false)
  const [version, setVersion] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<EffectResolution["outcome"] | null>(null)
  const [evidence, setEvidence] = useState("")
  const [busy, setBusy] = useState(false)
  const [acceptedVersion, setAcceptedVersion] = useState<string | null>(null)
  const [error, setError] = useState("")
  const mounted = useRef(true), flight = useRef(false), activeNow = useRef(active)
  activeNow.current = active
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const label = useId()
  const review = effect.review
  if (!review) return <p className="notice">An action needs verification before another write. Refresh the conversation to inspect it.</p>
  const accepted = acceptedVersion === review.receipt_version
  const stale = open && version !== review.receipt_version
  const disabled = busy || accepted || !active || !canReview || !review.can_review || stale
  async function refresh() {
    if (flight.current || !activeNow.current) return
    const auth = csrfToken()
    try { await onDone() }
    catch (reason) { if (mounted.current && csrfToken() === auth) setError(String(reason)) }
  }
  async function submit() {
    if (flight.current || disabled || !outcome || evidence.trim().length < 10 || !version) return
    flight.current = true; setBusy(true); setError("")
    const auth = csrfToken()
    try {
      await resolveEffect({ path: { effect_id: effect.id }, body: { outcome, evidence, receipt_version: version } })
      if (!mounted.current || csrfToken() !== auth) return
      setAcceptedVersion(version)
      try { await onDone() }
      catch { if (mounted.current && csrfToken() === auth) setError("Review recorded. Refresh the conversation to see its current state.") }
    } catch (reason) {
      if (!mounted.current || csrfToken() !== auth) return
      if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) { onDenied(); return }
      setError(String(reason))
      if (reason instanceof ApiError && reason.status === 409) {
        try { await onDone() } catch { /* Keep the review draft and offer a read-only refresh. */ }
      }
    } finally {
      flight.current = false
      if (mounted.current && csrfToken() === auth) setBusy(false)
    }
  }
  return <Collapsible className="pending effect-review" open={open} onOpenChange={next => {
    if (busy) return
    if (next) { setVersion(review.receipt_version); setOutcome(null) }
    setOpen(next)
  }}>
    <div className="effect-review-heading">
      <div><h3>{review.status === "in_progress" ? "Action awaiting confirmation" : "Action needs review"}</h3>
        <p>{toolLabel(effect.tool_name)}</p></div>
      <CollapsibleTrigger asChild><Button type="button" variant="outline" size="sm" disabled={!active || busy}>
        {open ? "Hide action" : "Inspect action"}
      </Button></CollapsibleTrigger>
    </div>
    <p role="status">{review.status === "escalated"
      ? "This action has been unconfirmed for longer than the review threshold. It still blocks new writes in this conversation."
      : "New writes in this conversation wait for the action’s outcome. Reads and status checks remain available."}</p>
    {review.acknowledged_parts > 0 && <p>{review.acknowledged_parts} part{review.acknowledged_parts === 1 ? " is" : "s are"} confirmed. Verify the remaining parts; do not repeat the whole action.</p>}
    <CollapsibleContent>
      <p>Started <time dateTime={review.created_at}>{new Date(review.created_at).toLocaleString()}</time></p>
      <details><summary>Arguments and recorded evidence</summary>
        <pre tabIndex={0} aria-label="Action arguments">{JSON.stringify(effect.arguments, null, 2)}</pre>
        <pre tabIndex={0} aria-label="Recorded action evidence">{JSON.stringify(review.recorded_evidence, null, 2)}</pre>
      </details>
      {!canReview && <p role="status">You have viewer access. A chat contributor must record the outcome.</p>}
      {canReview && !review.can_review && <p role="status">Stop or finish the active task before recording a review.</p>}
      {stale && <p role="alert">The recorded evidence changed. Your notes are preserved.
        <Button type="button" variant="ghost" size="sm" onClick={() => { setVersion(review.receipt_version); setOutcome(null); setError("") }}>Review updated evidence</Button></p>}
      <form onSubmit={event => { event.preventDefault(); void submit() }}>
        <fieldset disabled={disabled}><legend>Verified outcome</legend>
          <div className="effect-review-choices">
            <Button type="button" variant={outcome === "completed" ? "secondary" : "outline"} aria-pressed={outcome === "completed"}
              onClick={() => setOutcome("completed")}>Completed</Button>
            <Button type="button" variant={outcome === "partially_completed" ? "secondary" : "outline"} aria-pressed={outcome === "partially_completed"}
              onClick={() => setOutcome("partially_completed")}>Partially completed</Button>
            <Button type="button" variant={outcome === "not_executed" ? "secondary" : "outline"} aria-pressed={outcome === "not_executed"}
              disabled={!review.can_mark_not_executed} onClick={() => setOutcome("not_executed")}>Not executed</Button>
          </div>
          {outcome === "partially_completed" && <p>Identify the completed parts and verify that the remainder did not run. If any part is still uncertain, leave the action unresolved.</p>}
          <label htmlFor={label}>Evidence checked at the destination</label>
          <Textarea id={label} value={evidence} onChange={event => setEvidence(event.target.value)} maxLength={20000}
            placeholder="Record the object IDs, provider audit entries, or other evidence that establishes what happened." />
        </fieldset>
        <p>Record a verified outcome only. If it is still unknown, leave this action unresolved. Recording a review does not resend the action.</p>
        <Button type="submit" disabled={disabled || !outcome || evidence.trim().length < 10}>{accepted ? "Review recorded" : busy ? "Recording…" : "Record verified outcome"}</Button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {(error || accepted) && <Button type="button" variant="ghost" size="sm" disabled={busy || !active} onClick={() => void refresh()}>Refresh conversation</Button>}
    </CollapsibleContent>
  </Collapsible>
}
