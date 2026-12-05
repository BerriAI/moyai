import { useEffect, useId, useRef, useState } from "react"
import { ArrowLeft, Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import {
  decideBotAccessRequest, getBotAccessRequest, getBotAccessRequests, listBotAccessRequests, listBotPeerAccessRequests, updateBotAccessRequest,
  type BotAccessReview,
} from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import { BotPeerReviewList } from "./bot-peer-requests"

/** The same screen serves inaccessible, missing and archived target links. */
export function BotAccessRequestPage({ botId, onGranted, settings = false }: {
  botId: string; onGranted: () => void; settings?: boolean
}) {
  const read = useBotRead(botId, async signal => (await getBotAccessRequest({ path: { bot_id: botId }, signal })).data)
  const write = useBotWrite(read.clear), [reason, setReason] = useState(""), id = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { document.title = "Request bot access · Moyai"; heading.current?.focus() }, [botId])
  const state = read.data?.state
  return <section className="bots-inventory bot-access-request">
    <header className="bots-heading"><h1 ref={heading} tabIndex={-1}>Request bot access</h1><Button variant="ghost" asChild><a href="#bots"><ArrowLeft />All bots</a></Button></header>
    <p>You do not have permission to use this bot. A request does not reveal its name, owner, conversation or resources.</p>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {state === "granted" ? <div role="status"><p>You now have access to this bot.</p><Button onClick={onGranted}>Open bot</Button></div>
        : state === "pending" ? <div><p role="status">Request recorded. If this bot is available, someone with Can share can review it. Access will appear here once approved.</p>
          <Button variant="outline" disabled={write.busy} onClick={() => void write.run(
            () => updateBotAccessRequest({ path: { bot_id: botId }, body: { revision: read.data!.revision, action: "cancel" } }),
            read.refresh,
          )}>Cancel request</Button></div>
          : <form onSubmit={event => {
            event.preventDefault()
            if (read.data) void write.run(() => updateBotAccessRequest({
              path: { bot_id: botId }, body: { revision: read.data!.revision, action: "request", reason },
            }), () => { setReason(""); read.refresh() })
          }}>
            {state === "declined" && <p role="status">Your request was declined. You can send another request.</p>}
            {state === "cancelled" && <p role="status">Your request was cancelled.</p>}
            <div className="ns-field"><label htmlFor={`${id}-reason`}>Note for the reviewer (optional)</label>
              <Textarea id={`${id}-reason`} maxLength={1000} value={reason} onChange={event => setReason(event.target.value)} rows={3} />
              <p>If the bot is available, its creator and people with Can share can read your name, sign-in account and this note.</p></div>
            <Button disabled={write.busy}>{write.busy ? "Sending…" : "Request access"}</Button>
          </form>}
      {write.error && <p role="alert">{write.error} <Button variant="ghost" onClick={read.refresh}>Refresh request</Button></p>}
    </>}
    {settings && <Button variant="ghost" asChild><a href={`#bots/${botId}/general`}>Bot settings</a></Button>}
  </section>
}

export function BotAccessNotification() {
  const read = useBotRead("creator-access-notifications", async signal => (await listBotAccessRequests({ query: { limit: 1 }, signal })).data)
  const peers = useBotRead("creator-peer-notifications", async signal => (await listBotPeerAccessRequests({ query: { limit: 1 }, signal })).data)
  const total = (read.data?.total || 0) + (peers.data?.total || 0)
  if (!total) return read.error || peers.error ? <ReadNotice error="Access request notifications could not be loaded." retry={() => { read.refresh(); peers.refresh() }} /> : null
  return <div className="bot-access-notification" role="status"><Users aria-hidden="true" />
    <span>{total} pending access {total === 1 ? "request" : "requests"} for bots you created.</span>
    <Button variant="outline" size="sm" asChild><a href="#bots/requests">Review requests</a></Button>
  </div>
}

export function BotAccessRequestsPage({ userId }: { userId: string }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { document.title = "Bot access requests · Moyai"; heading.current?.focus() }, [])
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Bot access requests</h1><p>Review requests from people and other bots for bots you created.</p></div>
      <Button variant="outline" asChild><a href="#bots"><ArrowLeft />All bots</a></Button></header>
    <BotAccessReviewList userId={userId} />
    <BotPeerReviewList userId={userId} />
  </section>
}

export function BotAccessReviewList({ botId, userId, onChanged, onAccessLost }: {
  botId?: string; userId?: string; onChanged?: () => void; onAccessLost?: () => void
}) {
  const [before, setBefore] = useState<string>(), [reviewing, setReviewing] = useState<BotAccessReview>()
  const trigger = useRef<HTMLButtonElement | null>(null), [ack, setAck] = useState(false), id = useId()
  const read = useBotRead(`${botId || "created"}:${before || "newest"}`, async signal => (botId
    ? await getBotAccessRequests({ path: { bot_id: botId }, query: { before }, signal })
    : await listBotAccessRequests({ query: { before }, signal })).data)
  const write = useBotWrite(() => { read.clear(); onAccessLost?.() })
  function refresh() { setBefore(undefined); read.refresh(); onChanged?.() }
  const current = read.data?.items.find(item => item.id === reviewing?.id)
  const stale = Boolean(reviewing && (!current || current.revision !== reviewing.revision || current.bot_revision !== reviewing.bot_revision))
  if (!read.data) return <ReadState error={read.error} retry={() => { setBefore(undefined); read.refresh() }} />
  return <section aria-label="Access requests">
    <div className="bot-section-heading"><div><h2>Access requests</h2><p>{read.data.total ? `${read.data.total} pending` : "No pending access requests."}</p></div></div>
    <ReadNotice error={read.error} retry={read.refresh} />
    {write.error && !reviewing && <p role="alert">{write.error} <Button variant="ghost" size="sm" onClick={refresh}>Refresh requests</Button></p>}
    <div className="bot-member-list">{read.data.items.map(item => <div className="bot-access-review" key={item.id}>
      <div><strong>{item.requester_name}</strong><p>{item.requester_username || "Account unavailable"}</p>
        {!botId && <a href={`#bots/${item.bot_id}/sharing`}>{item.bot_name}</a>}
        {item.reason && <p className="bot-access-reason">{item.reason}</p>}</div>
      {item.requester_id === userId ? <p>Another person with Can share must review your request.</p> : <div className="bot-actions">
        <Button variant="outline" disabled={write.busy} onClick={() => void write.run(() => decideBotAccessRequest({
          path: { bot_id: item.bot_id, request_id: item.id },
          body: { revision: item.revision, bot_revision: item.bot_revision, action: "decline" },
        }), refresh)}>Decline<span className="sr-only"> request from {item.requester_name}</span></Button>
        <Button disabled={write.busy} onClick={event => { trigger.current = event.currentTarget; setAck(false); setReviewing(item) }}>
          Review<span className="sr-only"> request from {item.requester_name}</span></Button>
      </div>}
    </div>)}</div>
    {(before || read.data.next_cursor) && <div className="bot-actions">
      {before && <Button variant="outline" onClick={() => setBefore(undefined)}>Newest requests</Button>}
      {read.data.next_cursor && <Button variant="outline" onClick={() => setBefore(read.data?.next_cursor || undefined)}>Older requests</Button>}
    </div>}
    <Dialog open={Boolean(reviewing)} onOpenChange={open => { if (!open) setReviewing(undefined) }}><DialogContent className="native-settings-dialog"
      onCloseAutoFocus={event => { event.preventDefault(); if (trigger.current?.isConnected) trigger.current.focus() }}>
      <DialogHeader><DialogTitle>Grant Can use?</DialogTitle><DialogDescription>
        {reviewing?.requester_name} will be able to read this bot’s existing conversation, memory and managed sessions, and ask it to use granted resources.
        Their other permissions stay unchanged.
      </DialogDescription></DialogHeader>
      <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} />
        <label htmlFor={`${id}-ack`}>I understand this person can access existing bot history and use its granted resources, including other bots. Existing bot grants stay available to this larger audience.</label></div>
      {stale && <p role="alert">This request or bot changed. Close this dialog and review the latest requests.</p>}
      {write.error && <p role="alert">{write.error}</p>}
      <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setReviewing(undefined)}>Cancel</Button>
        <Button disabled={!ack || stale || write.busy} onClick={() => {
          if (reviewing) void write.run(() => decideBotAccessRequest({
            path: { bot_id: reviewing.bot_id, request_id: reviewing.id },
            body: { revision: reviewing.revision, bot_revision: reviewing.bot_revision, action: "approve", acknowledge_history: ack },
          }), () => { setReviewing(undefined); refresh() })
        }}>{write.busy ? "Granting…" : "Grant Can use"}</Button></div>
    </DialogContent></Dialog>
  </section>
}
