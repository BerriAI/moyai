import { useLayoutEffect, useRef, useState } from "react"
import { MessageCircleQuestion } from "lucide-react"
import { Button } from "@/components/ui/button"
import { createSessionAnswer, type ApprovalReply, type PendingRequests as Pending } from "../generated/api"
import { ProductCredentialRequest } from "./product-credentials"
import { QuestionChoices } from "./question-choices"
import { CalendarApprovalDetails, calendarApprovalTitle } from "./calendar-approval"
import { AutomationApprovalDetails } from "./automation-approval"
import { BrowserLoginCard, browserLoginMetadata, type LoginOutcome } from "./browser-login"
import { BotAccountRequest } from "../bots/bot-account-request"

function metadataText(value: { [key: string]: unknown } | undefined, key: string): string | undefined {
  const item = value?.[key]
  return typeof item === "string" ? item : undefined
}
export function PendingRequests({ pending, turnId, sessionId, submitted, onAccepted, onDone, onOpenComputer, submitAnswer, botId, userId }: { pending: Pending; turnId: string; sessionId: string; submitted: boolean; onAccepted: () => void; onDone: () => Promise<void>; onOpenComputer: () => void; submitAnswer?: (body: ApprovalReply) => Promise<unknown>; botId?: string; userId?: string }) {
  const [values, setValues] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const [approvals, setApprovals] = useState<Record<string, boolean>>({})
  const [browserLogins, setBrowserLogins] = useState<Record<string, LoginOutcome>>({})
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const restoreFocus = useRef<HTMLElement | null>(null)
  const requestKey = useRef(crypto.randomUUID())
  const submitting = useRef(false)
  const disabled = busy || submitted
  useLayoutEffect(() => {
    if (busy || submitted || !restoreFocus.current) return
    const target = restoreFocus.current
    restoreFocus.current = null
    if (target.isConnected && document.activeElement === document.body) target.focus()
  }, [busy, submitted])
  const questions = pending.questions
  const credentials = pending.calls.filter(call => call.tool_name === "credentials_request")
  const logins = pending.calls.filter(call => call.tool_name === "request_browser_login")
  const unknown = pending.calls.some(call => !["ask_user_question", "credentials_request", "request_browser_login"].includes(call.tool_name))
  const isComplete = (nextValues: typeof values, nextCustom: typeof custom, nextLogins = browserLogins) => questions.every(({ id, questions }) => questions.every(question => {
    const key = `${id}:${question.header}`
    return Boolean(nextCustom[key]?.trim() || nextValues[key]?.length)
  })) && pending.approvals.every(call => typeof approvals[call.tool_call_id] === "boolean")
    && logins.every(call => Boolean(nextLogins[call.tool_call_id]))
  const requiresContinue = pending.approvals.length > 0 || credentials.length > 0 || logins.length > 1 || (logins.length > 0 && questions.length > 0)
  async function refreshSubmitted() {
    setBusy(true); setError("")
    try { await onDone() }
    catch { setError("Your response was sent, but the conversation could not be refreshed.") }
    finally { setBusy(false) }
  }
  async function submit(nextValues = values, nextCustom = custom, nextLogins = browserLogins) {
    if (submitting.current || submitted || unknown) return
    if (!isComplete(nextValues, nextCustom, nextLogins)) {
      setError(requiresContinue ? "Complete the remaining questions and approval requests before continuing." : "Answer the remaining questions before continuing.")
      return
    }
    submitting.current = true
    restoreFocus.current = document.activeElement instanceof HTMLElement && form.current?.contains(document.activeElement)
      ? document.activeElement : null
    setBusy(true); setError("")
    const answers = Object.fromEntries(questions.map(({ id, questions }) => [id, { answers: questions.map(question => {
      const key = `${id}:${question.header}`
      return { header: question.header, selected: nextCustom[key]?.trim() ? [] : nextValues[key] ?? [], custom_answer: nextCustom[key]?.trim() || null }
    }) }]))
    const body: ApprovalReply = { turn_id: turnId, request_key: requestKey.current, approvals, answers, ...(logins.length ? { browser_logins: nextLogins } : {}) }
    let completed = true
    try {
      if (submitAnswer) await submitAnswer(body)
      else {
        const { data } = await createSessionAnswer({ path: { session_id: sessionId }, body })
        completed = data.status !== "waiting"
      }
    }
    catch (e) {
      submitting.current = false
      setError(String(e)); setBusy(false)
      return
    }
    // Once accepted, only refresh the conversation; never reopen this answer.
    restoreFocus.current = null
    if (completed) onAccepted()
    else {
      submitting.current = false
      requestKey.current = crypto.randomUUID()
      setApprovals({})
    }
    await refreshSubmitted()
  }
  if (pending.account_request) return botId && userId && pending.calls[0]
    ? <BotAccountRequest key={pending.calls[0].tool_call_id} request={pending.account_request}
      botId={botId} userId={userId} sessionId={sessionId} turnId={turnId} toolCallId={pending.calls[0].tool_call_id}
      submitted={submitted} onAccepted={onAccepted} onDone={onDone} />
    : null
  return <>
    {credentials.map(call => {
      const requestId = metadataText(pending.metadata[call.tool_call_id], "request_id")
      return <div className="pending" key={call.tool_call_id}><h3>Secure access requested</h3><p>Provide access through the secure form to continue this task.</p>{requestId ? <ProductCredentialRequest requestId={requestId} onResolved={onDone} /> : <p role="alert">This request has no secure form reference. Refresh the session to check its current state.</p>}</div>
    })}
    {unknown && <p className="notice" role="status">This task is waiting for an input that this client cannot resolve.</p>}
    {(questions.length > 0 || pending.approvals.length > 0 || logins.length > 0) && <form ref={form} aria-busy={busy} className={questions.length ? "question-form" : "pending"} onSubmit={e => { e.preventDefault(); void submit() }}>
    {questions.length
      ? <div className="question-form-header"><MessageCircleQuestion size={14} aria-hidden="true" /><h3>{questions.reduce((count, item) => count + item.questions.length, 0) > 1 ? "Questions" : "Question"}</h3>{disabled && <span className="question-send-status" role="status">{submitted ? "Answer sent" : "Sending…"}</span>}</div>
      : logins.length === 0 && <h3>Your input is needed</h3>}
    {logins.map(call => <BrowserLoginCard key={call.tool_call_id} metadata={browserLoginMetadata(pending.metadata[call.tool_call_id])}
      outcome={browserLogins[call.tool_call_id]} disabled={disabled} onOpen={onOpenComputer}
      onAnswer={outcome => {
        if (submitting.current) return
        const next = { ...browserLogins, [call.tool_call_id]: outcome }
        setBrowserLogins(next)
        if (!requiresContinue && isComplete(values, custom, next)) void submit(values, custom, next)
      }} />)}
    {questions.map(({ id, questions }) => questions.map(question => {
      const key = `${id}:${question.header}`
      return <QuestionChoices key={key} question={question} selected={values[key] ?? []} customAnswer={custom[key] ?? ""} disabled={disabled}
        onSelect={selected => {
          if (submitting.current) return
          const nextValues = { ...values, [key]: selected }, nextCustom = { ...custom, [key]: "" }
          setValues(nextValues); setCustom(nextCustom)
          if (!question.multi_select && !requiresContinue && isComplete(nextValues, nextCustom)) void submit(nextValues, nextCustom)
        }}
        onCustomAnswer={value => {
          if (submitting.current) return
          setCustom(previous => ({ ...previous, [key]: value }))
          if (value.trim()) setValues(previous => ({ ...previous, [key]: [] }))
        }} />
    }))}
    {pending.approvals.map(call => <fieldset key={call.tool_call_id} className={questions.length ? "question-approval" : undefined}>
      <legend>{call.bot_creation ? "Create this private bot?" : calendarApprovalTitle(call.calendar_change) ?? call.automation_approval?.title ?? `Allow ${call.tool_name.replaceAll("_", " ")}?`}</legend>
      {call.bot_creation ? <div className="automation-approval">
        <p><strong>{call.bot_creation.name}</strong></p>
        {call.bot_creation.description && <p>{call.bot_creation.description}</p>}
        <p>You will own this bot and pay for its usage. It starts with its own chat and memory and no connected accounts, secrets, or invited members.</p>
        <dl>
          <dt>Avatar</dt><dd>{call.bot_creation.avatar}</dd>
          <dt>Instructions</dt><dd className="automation-approval-prompt" tabIndex={0} role="region" aria-label="Proposed bot instructions">{call.bot_creation.instructions || "No custom instructions"}</dd>
        </dl>
        <p>You have seven days to accept this proposal.</p>
      </div> : call.calendar_change ? <CalendarApprovalDetails change={call.calendar_change} /> : <AutomationApprovalDetails call={call} />}
      <div className="question-options">{[true, false].map(value => <Button key={String(value)} type="button" disabled={disabled}
        variant={approvals[call.tool_call_id] === value ? "secondary" : "outline"}
        onClick={() => setApprovals(previous => ({ ...previous, [call.tool_call_id]: value }))}>
        {value ? "Allow this action" : "Decline"}
      </Button>)}</div>
    </fieldset>)}
    {credentials.length > 0 && <p>Resolve secure access above before continuing with these answers.</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {submitted && <div className={questions.length ? "question-form-actions" : undefined}><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void refreshSubmitted()}>Refresh conversation</Button></div>}
    {requiresContinue && <div className={questions.length ? "question-form-actions" : undefined}><Button type="submit" disabled={disabled || unknown || !isComplete(values, custom)}>{submitted ? "Submitted" : busy ? "Submitting…" : "Continue"}</Button></div>}
  </form>}
  </>
}
