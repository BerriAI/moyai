import { useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  decideBotPeerAccessRequest, getBotPeerAccessRequests, getBotPeerRequest,
  listBotPeerAccessRequests, listSentBotPeerRequests, updateBotPeerRequest,
  type BotPeerRequestReview, type BotSummary,
} from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

/** Accept only an explicit UUID or a link to this Moyai installation. */
function targetId(value: string): string | undefined {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const text = value.trim()
  if (uuid.test(text)) return text.toLowerCase()
  try {
    const url = new URL(text, location.origin)
    if (url.origin !== location.origin || url.pathname !== "/") return undefined
    const id = url.hash.match(/^#bots\/([^/?]+)(?:\/[^?]*)?(?:\?.*)?$/)?.[1]
    return id && uuid.test(id) ? id.toLowerCase() : undefined
  } catch { return undefined }
}

export function BotPeerRequestsPanel({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const [before, setBefore] = useState<string>(), [requesting, setRequesting] = useState<string>()
  const trigger = useRef<HTMLButtonElement | null>(null)
  const read = useBotRead(`${bot.id}:sent-peer-requests:${before || ""}`, async signal => (await listSentBotPeerRequests({
    path: { bot_id: bot.id }, query: { before }, signal,
  })).data)
  const write = useBotWrite(onAccessLost)
  const refresh = () => { setBefore(undefined); read.refresh(); onChanged() }
  if (!read.data) return <ReadState error={read.error} retry={refresh} />
  return <section className="bot-peer-section" aria-label="Requests to other bots">
    <div className="bot-section-heading"><div><h2>Requests to other bots</h2><p>Use a bot link to ask its maintainers for a connection.</p></div>
      <Button variant="outline" disabled={bot.state === "archived"} onClick={event => { trigger.current = event.currentTarget; setRequesting("") }}>Request bot connection</Button></div>
    <ReadNotice error={read.error} retry={refresh} />
    {!read.data.items.length && <p>No bot connection requests yet.</p>}
    <div className="bot-member-list">{read.data.items.map(item => <div className="bot-access-review" key={item.target_bot_id}>
      <div><strong>Bot {item.target_bot_id}</strong><p>{{
        pending: "Request recorded. If this bot is available, its maintainers can review it.",
        granted: "Access granted. Send a new chat message to use the connection.",
        declined: "Request declined.", cancelled: "Request cancelled.", not_requested: "No current access.",
      }[item.state]}</p></div>
      {item.state === "pending" ? <Button variant="outline" disabled={write.busy} onClick={() => void write.run(() => updateBotPeerRequest({
        path: { bot_id: bot.id, target_id: item.target_bot_id }, body: { revision: item.revision, action: "cancel" },
      }), refresh)}>Cancel connection request</Button> : item.state !== "granted" && <Button variant="outline" onClick={event => {
        trigger.current = event.currentTarget; setRequesting(item.target_bot_id)
      }}>Request again</Button>}
    </div>)}</div>
    {write.error && <p role="alert">{write.error} <Button variant="ghost" onClick={refresh}>Refresh requests</Button></p>}
    {(before || read.data.next_cursor) && <div className="bot-actions">
      {before && <Button variant="outline" onClick={() => setBefore(undefined)}>Newest requests</Button>}
      {read.data.next_cursor && <Button variant="outline" onClick={() => setBefore(read.data?.next_cursor || undefined)}>Older requests</Button>}
    </div>}
    <Dialog open={requesting !== undefined} onOpenChange={open => { if (!open) setRequesting(undefined) }}>
      <DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); if (trigger.current?.isConnected) trigger.current.focus() }}>
        <DialogHeader><DialogTitle>Request a bot connection</DialogTitle><DialogDescription>
          A request does not reveal the target’s name, owner or conversations. Its maintainers decide whether to grant access.
        </DialogDescription></DialogHeader>
        {requesting !== undefined && <RequestForm bot={bot} initial={requesting} onAccessLost={onAccessLost}
          onSaved={() => { setRequesting(undefined); refresh() }} onClose={() => setRequesting(undefined)} />}
      </DialogContent>
    </Dialog>
  </section>
}

function RequestForm({ bot, initial, onSaved, onClose, onAccessLost }: {
  bot: BotSummary; initial: string; onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const [input, setInput] = useState(initial), [reason, setReason] = useState(""), [ack, setAck] = useState(false)
  const target = targetId(input), id = useId(), write = useBotWrite(onAccessLost)
  const read = useBotRead(`${bot.id}:request:${target || ""}`, async signal => target
    ? (await getBotPeerRequest({ path: { bot_id: bot.id, target_id: target }, signal })).data : null, { clearOnError: true })
  const state = read.data?.state, pending = state === "pending" || state === "granted"
  return <form onSubmit={event => {
    event.preventDefault()
    if (target && target !== bot.id && read.data && ack && !pending) void write.run(() => updateBotPeerRequest({
      path: { bot_id: bot.id, target_id: target }, body: { revision: read.data!.revision, action: "request", reason, acknowledge_audience: ack },
    }), onSaved)
  }}><div className="ns-fields">
    <div className="ns-field"><label htmlFor={`${id}-target`}>Bot link or ID</label>
      <Input id={`${id}-target`} value={input} maxLength={2048} onChange={event => { setInput(event.target.value); setAck(false) }} />
      {input && !target && <p role="alert">Enter a bot ID or a bot link from this Moyai installation.</p>}
      {target === bot.id && <p role="alert">Choose another bot.</p>}
    </div>
    {target && !read.data && <ReadState error={read.error} retry={read.refresh} />}
    {pending && <p role="status">{state === "granted" ? "This bot already has access. Send a fresh chat message to use it." : "A request is already pending."}</p>}
    <div className="ns-field"><label htmlFor={`${id}-reason`}>Connection note (optional)</label>
      <Textarea id={`${id}-reason`} value={reason} maxLength={1000} rows={3} onChange={event => setReason(event.target.value)} /></div>
    <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} />
      <label htmlFor={`${id}-ack`}>I agree to share {bot.name}, its audience counts, my name, sign-in account and this note with the target’s reviewers. If approved, everyone who can use {bot.name}, now or later and through other bots, can reach the target’s web history and granted resources.</label></div>
    {write.error && <p role="alert">{write.error} <Button type="button" variant="ghost" onClick={read.refresh}>Refresh request</Button></p>}
  </div><div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
    <Button disabled={write.busy || !target || target === bot.id || !read.data || !ack || pending}>{write.busy ? "Sending…" : "Send connection request"}</Button>
  </div></form>
}

export function BotPeerReviewList({ botId, userId, onChanged, onAccessLost }: {
  botId?: string; userId: string; onChanged?: () => void; onAccessLost?: () => void
}) {
  const [before, setBefore] = useState<string>(), [reviewing, setReviewing] = useState<BotPeerRequestReview>()
  const [ack, setAck] = useState(false), trigger = useRef<HTMLButtonElement | null>(null), id = useId()
  const read = useBotRead(`${botId || "created"}:peer-reviews:${before || ""}`, async signal => (botId
    ? await getBotPeerAccessRequests({ path: { bot_id: botId }, query: { before }, signal })
    : await listBotPeerAccessRequests({ query: { before }, signal })).data)
  const write = useBotWrite(() => { read.clear(); onAccessLost?.() })
  const refresh = () => { setBefore(undefined); read.refresh(); onChanged?.() }
  const current = read.data?.items.find(item => item.id === reviewing?.id)
  const stale = Boolean(reviewing && (!current || current.revision !== reviewing.revision
    || current.source_revision !== reviewing.source_revision || current.target_revision !== reviewing.target_revision))
  if (!read.data) return <ReadState error={read.error} retry={refresh} />
  function decide(item: BotPeerRequestReview, action: "approve" | "decline") {
    void write.run(() => decideBotPeerAccessRequest({
      path: { bot_id: item.target_bot_id, request_id: item.id },
      body: { revision: item.revision, source_revision: item.source_revision, target_revision: item.target_revision, action, acknowledge_audience: action === "approve" && ack },
    }), () => { setReviewing(undefined); refresh() })
  }
  return <section className="bot-peer-section" aria-label="Bot connection requests">
    <div className="bot-section-heading"><div><h2>Bot connection requests</h2><p>{read.data.total ? `${read.data.total} pending` : "No pending bot connection requests."}</p></div></div>
    <ReadNotice error={read.error} retry={refresh} />
    {write.error && !reviewing && <p role="alert">{write.error} <Button variant="ghost" onClick={refresh}>Refresh requests</Button></p>}
    <div className="bot-member-list">{read.data.items.map(item => <div className="bot-access-review" key={item.id}>
      <div><strong>{item.source_name}</strong><p>Requested by {item.requester_name} · {item.requester_username || "Account unavailable"}</p>
        {!botId && <a href={`#bots/${item.target_bot_id}/sharing`}>To {item.target_name}</a>}
        <p>{item.source_user_count} people and {item.source_bot_count} bots currently have direct use access to the source.</p>
        {item.reason && <p className="bot-access-reason">{item.reason}</p>}</div>
      {item.requester_id === userId ? <p>Another person with Can share must review your request.</p> : <div className="bot-actions">
        <Button variant="outline" disabled={write.busy} onClick={() => decide(item, "decline")}>Decline<span className="sr-only"> connection from {item.source_name}</span></Button>
        <Button disabled={write.busy} onClick={event => { trigger.current = event.currentTarget; setReviewing(item); setAck(false) }}>Review<span className="sr-only"> connection from {item.source_name}</span></Button>
      </div>}
    </div>)}</div>
    {(before || read.data.next_cursor) && <div className="bot-actions">
      {before && <Button variant="outline" onClick={() => setBefore(undefined)}>Newest requests</Button>}
      {read.data.next_cursor && <Button variant="outline" onClick={() => setBefore(read.data?.next_cursor || undefined)}>Older requests</Button>}
    </div>}
    <Dialog open={Boolean(reviewing)} onOpenChange={open => { if (!open) setReviewing(undefined) }}>
      <DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); if (trigger.current?.isConnected) trigger.current.focus() }}>
        <DialogHeader><DialogTitle>Grant bot connection?</DialogTitle><DialogDescription>
          {reviewing?.source_name} will be able to read {reviewing?.target_name}’s existing web conversations and send work using its granted resources.
          This grants no direct human membership or settings access.
        </DialogDescription></DialogHeader>
        <p>{reviewing?.source_user_count} people and {reviewing?.source_bot_count} bots have direct use access to the source. Indirect users and later sharing can enlarge that audience.</p>
        <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} />
          <label htmlFor={`${id}-ack`}>I understand the source’s current and future users, including people reaching it through other bots, can use this connection to access existing web history and granted resources.</label></div>
        {stale && <p role="alert">This request or either bot changed. Close the dialog and review it again.</p>}
        {write.error && <p role="alert">{write.error}</p>}
        <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setReviewing(undefined)}>Cancel</Button>
          <Button disabled={write.busy || !ack || stale} onClick={() => { if (reviewing) decide(reviewing, "approve") }}>{write.busy ? "Granting…" : "Grant connection"}</Button></div>
      </DialogContent>
    </Dialog>
  </section>
}
