import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { ApiError } from "../api"
import {
  cancelSessionBotQuestion, createSessionAnswer, listSessionBotQuestions,
  type BotQuestionItem, type ListSessionBotQuestionsData,
} from "../generated/api"
import { PendingRequests } from "../messages/pending-requests"
import { ReadNotice, useBotRead, useBotWrite } from "./bot-state"

type QuestionView = NonNullable<ListSessionBotQuestionsData["query"]>["view"]
export const questionLabels = {
  pending: "Needs your answer", settling: "Saving question", answered: "Answer received",
  expired: "Expired without an answer", cancelled: "No longer active", stale: "Access changed",
} satisfies Record<BotQuestionItem["state"], string>

/** Independent decisions reuse the native answer form and original turn ID. */
export function BotQuestions({ sessionId, onDone }: { sessionId: string; onDone: () => Promise<void> }) {
  const [view, setView] = useState<QuestionView>("open")
  const [before, setBefore] = useState<string>()
  const read = useBotRead(`${sessionId}:questions:${view}:${before || ""}`, async signal => (
    await listSessionBotQuestions({ path: { session_id: sessionId }, query: { view, before }, signal })
  ).data, { pollMs: 3000 })
  const choose = (next: QuestionView) => { setView(next); setBefore(undefined) }
  if (!read.data?.has_questions && !read.data?.items?.length && !read.error && !before) return null
  return <section className="bot-questions" aria-label="Saved bot questions">
    <div className="bot-section-heading"><div><h2>Questions for you</h2>
      <p>Each answer belongs to its original request. The bot can keep working on other tasks.</p></div>
      <Button type="button" variant="ghost" size="sm" onClick={read.refresh}>Refresh questions</Button>
    </div>
    <div className="bot-actions" role="group" aria-label="Filter saved questions">
      <Button type="button" variant={view === "open" ? "secondary" : "ghost"} aria-pressed={view === "open"} onClick={() => choose("open")}>Open questions</Button>
      <Button type="button" variant={view === "closed" ? "secondary" : "ghost"} aria-pressed={view === "closed"} onClick={() => choose("closed")}>Closed questions</Button>
    </div>
    <ReadNotice error={read.error} retry={read.refresh} />
    {read.data?.items?.map(item => <QuestionItem key={item.turn_id} item={item} onAccessLost={read.clear}
      onDone={async () => { read.refresh(); await onDone() }} />)}
    {read.data && !read.data.items?.length && <p className="notice" role="status">
      {view === "open" ? "No open questions for you on this page." : "No closed questions for you on this page."}
    </p>}
    {(before || read.data?.next_before) && <div className="bot-actions">
      {before && <Button type="button" variant="outline" size="sm" onClick={() => setBefore(undefined)}>Newest questions</Button>}
      {read.data?.next_before && <Button type="button" variant="outline" size="sm" onClick={() => setBefore(read.data?.next_before || undefined)}>Older questions</Button>}
    </div>}
  </section>
}

function QuestionItem({ item, onDone, onAccessLost }: {
  item: BotQuestionItem; onDone: () => Promise<void>; onAccessLost: () => void
}) {
  const [submitted, setSubmitted] = useState(false)
  const [answering, setAnswering] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const write = useBotWrite(onAccessLost)
  async function mutation<T>(run: () => Promise<T>): Promise<T> {
    try { return await run() }
    catch (error) {
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) onAccessLost()
      else if (error instanceof ApiError && error.status === 409) await onDone()
      throw error
    }
  }
  return <article className="bot-question-item" aria-label={item.summary}>
    <div className="bot-question-meta"><strong>{questionLabels[item.state]}</strong>
      <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time></div>
    {item.reason && <p role="status">{item.reason}</p>}
    {item.pending ? <>
      {item.deadline && <p className="notice">Optional question. If unanswered, it expires at {new Date(item.deadline).toLocaleTimeString()}.</p>}
      <PendingRequests pending={item.pending} turnId={item.turn_id} sessionId={item.session_id}
        submitted={submitted} onAccepted={() => setSubmitted(true)} onDone={onDone}
        onOpenComputer={() => {}}
        submitAnswer={async body => {
          setAnswering(true)
          try { return await mutation(() => createSessionAnswer({ path: { session_id: item.session_id }, body })) }
          finally { setAnswering(false) }
        }} />
    </> : <p className="bot-question-summary">{item.summary}</p>}
    <Dialog open={confirm} onOpenChange={open => { if (!write.busy) setConfirm(open) }}>
      {item.can_cancel && !submitted && <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" disabled={write.busy || answering}>Cancel question</Button>
      </DialogTrigger>}
      <DialogContent className="native-settings-dialog" onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}>
        <DialogHeader><DialogTitle>Cancel this question?</DialogTitle>
          <DialogDescription>A later answer will not continue this request. The bot’s other work keeps running.</DialogDescription></DialogHeader>
        {write.error && <p role="alert">{write.error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={write.busy} onClick={() => setConfirm(false)}>Keep question</Button>
          <Button type="button" disabled={write.busy} onClick={() => void write.run(
            () => mutation(() => cancelSessionBotQuestion({ path: { session_id: item.session_id, turn_id: item.turn_id } })),
            () => { setSubmitted(true); setConfirm(false); void onDone() },
          )}>{write.busy ? "Cancelling…" : "Cancel question"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </article>
}
