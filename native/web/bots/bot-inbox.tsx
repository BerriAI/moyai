import { useEffect, useRef, useState } from "react"
import { ArrowLeft, ExternalLink, Inbox } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  createSessionAnswer, getBotInbox, listBotInbox, updateBotInboxItem,
  type BotInboxEdit, type BotInboxItem, type ListBotInboxData,
} from "../generated/api"
import { ApiError, csrfToken } from "../api"
import { PendingRequests } from "../messages/pending-requests"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

const views = [
  { value: "open", label: "Open" }, { value: "snoozed", label: "Snoozed" },
  { value: "dismissed", label: "Dismissed" }, { value: "all", label: "All" },
] satisfies { value: NonNullable<ListBotInboxData["query"]>["view"]; label: string }[]
const labels = {
  decision: "Decision", permission: "Permission request", review_pr: "Review PR",
  merge_pr: "Merge request", report: "Report", fyi: "FYI",
} satisfies Record<BotInboxItem["kind"], string>

export function BotInboxPage({ route, botId, userId }: { route: string; botId?: string; userId: string }) {
  const params = new URLSearchParams(route.split("?")[1])
  const view = views.find(item => item.value === params.get("view"))?.value ?? "open"
  const before = params.get("before") || undefined
  const key = JSON.stringify([botId, view, before])
  const heading = useRef<HTMLHeadingElement>(null)
  const [status, setStatus] = useState("")
  useEffect(() => {
    setStatus("")
    if (!botId) { document.title = "Needs you · Moyai"; heading.current?.focus() }
  }, [key, botId])
  const read = useBotRead(key, async signal => {
    const query = { view, before, limit: 50 }
    return botId
      ? (await getBotInbox({ path: { bot_id: botId }, query, signal })).data
      : (await listBotInbox({ query, signal })).data
  })
  const destination = (nextView = view, cursor?: string) => {
    const next = new URLSearchParams()
    if (nextView !== "open") next.set("view", nextView)
    if (cursor) next.set("before", cursor)
    return `#bots/${botId ? `${botId}/` : ""}inbox${next.size ? `?${next}` : ""}`
  }
  const changed = (state: BotInboxEdit["state"]) => {
    setStatus(state === "open" ? "Reopened for you." : state === "snoozed" ? "Snoozed for you for one day." : "Dismissed for you.")
    heading.current?.focus()
    read.refresh()
  }
  return <section className={botId ? "bot-inbox" : "bots-inventory bot-inbox"}>
    {!botId && <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Needs you</h1>
      <p>Decisions, permission requests, pull requests and reports from your bots.</p>
    </div><Button variant="outline" asChild><a href="#bots"><ArrowLeft />All bots</a></Button></header>}
    {botId && <p ref={heading} tabIndex={-1}>Decisions, permission requests, pull requests and reports from this bot.</p>}
    <p className="bot-inbox-explanation">Snooze and dismiss apply only to your inbox. Answer questions here or open the original conversation for other requests. Answers appear in shared conversation history.</p>
    <div className="bot-work-filters" role="group" aria-label="Filter inbox">
      {views.map(item => <Button key={item.value} variant={view === item.value ? "secondary" : "ghost"}
        aria-pressed={view === item.value} onClick={() => { location.hash = destination(item.value) }}>{item.label}</Button>)}
      <Button variant="outline" onClick={read.refresh}>Refresh inbox</Button>
    </div>
    <p role="status" className="bot-inbox-status">{status}</p>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.length ? <ul className="bot-inbox-list" aria-label="Inbox items">{read.data.items.map(item =>
        <InboxItem key={`${key}:${item.id}`} item={item} userId={userId} onChanged={changed} onRefresh={read.refresh} onAccessLost={read.clear} />,
      )}</ul> : <div className="bot-empty"><Inbox aria-hidden="true" /><h2>{view === "open" ? "Nothing needs you here" : `No ${view === "all" ? "" : view + " "}items`}</h2>
        <p>{view === "open" ? "New requests and reports appear here as your bots work." : "Try another filter to see other items."}</p>
        {view !== "open" && <Button variant="outline" asChild><a href={destination("open")}>Show open items</a></Button>}
      </div>}
    </>}
    <div className="bot-actions">
      {before && <Button variant="outline" asChild><a href={destination()}>Newest items</a></Button>}
      {read.data?.next_cursor && <Button variant="outline" asChild><a href={destination(view, read.data.next_cursor)}>Older items</a></Button>}
    </div>
    <p className="bot-hint">Response controls appear only for the person who can answer. Reports and attached PRs are visible to people who can use the bot. Slack work stays in its original thread.</p>
  </section>
}

function InboxItem({ item, userId, onChanged, onRefresh, onAccessLost }: {
  item: BotInboxItem; userId: string; onChanged: (state: BotInboxEdit["state"]) => void; onRefresh: () => void; onAccessLost: () => void
}) {
  const write = useBotWrite(onAccessLost)
  const [submitted, setSubmitted] = useState(false)
  const live = useRef(true), auth = useRef(csrfToken())
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const current = () => live.current && auth.current === csrfToken()
  const inlineQuestion = Boolean(item.pending_question && item.turn_id)
  const request = item.kind === "decision" || item.kind === "permission"
  const edit = (state: BotInboxEdit["state"]) => void write.run(async () => {
    try {
      return await updateBotInboxItem({ path: { bot_id: item.bot_id, item_key: item.id }, body: {
        revision: item.revision, state,
        snoozed_until: state === "snoozed" ? new Date(Date.now() + 86400000).toISOString() : null,
      } })
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) onRefresh()
      throw error
    }
  }, () => onChanged(state))
  return <li><article aria-label={item.title} className="bot-inbox-item">
    <div className="bot-inbox-meta"><span data-kind={item.kind}>{labels[item.kind]}</span>
      <span>{item.bot_name} · <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time></span></div>
    <h2>{item.title}</h2><p className="bot-inbox-summary" tabIndex={0} aria-label={`${item.title} details`}>{item.summary}</p>
    <p className="bot-hint">{item.session_title}</p>
    {item.url && <p className="bot-hint">Check current PR status and checks at the provider. This item does not approve or merge it.</p>}
    {item.state !== "open" && <p className="bot-inbox-state">{item.state === "snoozed" && item.snoozed_until
      ? `Snoozed until ${new Date(item.snoozed_until).toLocaleString()}` : "Dismissed for you"}</p>}
    <div className="bot-actions">
      <Button variant={request && !inlineQuestion ? "default" : "outline"} asChild><a href={`#${item.session_id}`}>{request && !inlineQuestion ? "Respond in chat" : "Open conversation"}</a></Button>
      {item.url && <Button variant="outline" asChild><a href={item.url} target="_blank" rel="noopener noreferrer">View PR<ExternalLink /></a></Button>}
      {item.state === "open" && <Button variant="ghost" disabled={write.busy} onClick={() => edit("snoozed")}>Snooze 1 day</Button>}
      {item.state !== "dismissed" && <Button variant="ghost" disabled={write.busy} onClick={() => edit("dismissed")}>Dismiss</Button>}
      {item.state !== "open" && <Button variant="ghost" disabled={write.busy} onClick={() => edit("open")}>Reopen</Button>}
    </div>
    {item.pending_question && item.turn_id && <details className="bot-inbox-question">
      <summary>Respond</summary>
      <PendingRequests key={`${item.session_id}:${item.turn_id}`} pending={item.pending_question}
        turnId={item.turn_id} sessionId={item.session_id} botId={item.bot_id} userId={userId} submitted={submitted}
        onAccepted={() => { if (current()) setSubmitted(true) }}
        onDone={async () => { if (current()) onRefresh() }}
        onOpenComputer={() => { location.hash = item.session_id }}
        submitAnswer={async body => {
          try { await createSessionAnswer({ path: { session_id: item.session_id }, body }) }
          catch (error) {
            if (current() && error instanceof ApiError && [401, 403, 404].includes(error.status)) onAccessLost()
            throw error
          }
        }} />
    </details>}
    {write.error && <p role="alert">{write.error}</p>}
  </article></li>
}
