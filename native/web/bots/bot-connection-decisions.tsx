import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ApiError } from "../api"
import {
  decideBotConnectionDecision, getBotConnectionDecision, listBotConnectionDecisions,
  type BotConnectionDecisionInput, type BotConnectionDecisionView,
} from "../generated/api"
import { BotConnectionPermissions, defaultConnectionPermissions } from "./bot-connection-permissions"
import { botRequestLink, ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

export function BotConnectionDecisionPage({ route }: { route: string }) {
  const heading = useRef<HTMLHeadingElement>(null), link = botRequestLink(route)
  useEffect(() => { document.title = "Bot account request · Moyai"; heading.current?.focus() }, [])
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Bot account request</h1>
      <p>Review the exact account and who can use it before changing access.</p></div>
      <Button variant="outline" asChild><a href="#bots/personal-access">All personal access</a></Button>
    </header>
    {link.id ? <ConnectionDecisionDetail requestId={link.id} />
      : <p role="alert">This account request link is invalid. Open All personal access to find your requests.</p>}
  </section>
}

function ConnectionDecisionDetail({ requestId }: { requestId: number }) {
  const read = useBotRead(`connection-decision:${requestId}`, async signal => (
    await getBotConnectionDecision({ path: { request_id: requestId }, signal })
  ).data, { clearOnError: true })
  return <section className="bot-questions" aria-label="Bot account request">
    <div className="bot-section-heading"><h2>Requested account access</h2>
      <Button variant="ghost" onClick={read.refresh}>Refresh account request</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      <ConnectionDecision key={read.data.id} item={read.data} onChanged={read.refresh} onAccessLost={read.clear} />
    </>}
  </section>
}

export function BotConnectionRequests({ sessionId }: { sessionId?: string }) {
  const [before, setBefore] = useState<number>()
  const read = useBotRead(`connection-decisions:${sessionId || "all"}:${before || ""}`, async signal => (
    await listBotConnectionDecisions({ query: { session_id: sessionId, before }, signal })
  ).data, { clearOnError: true })
  if (sessionId && !read.data?.items.length && !read.error) return null
  return <section className="bot-questions" aria-label="Account requests for you">
    <div className="bot-section-heading"><div><h2>Account requests for you</h2>
      <p>The original requester chooses their own account. The bot can keep working while you decide.</p></div>
      <Button variant="ghost" onClick={read.refresh}>Refresh account requests</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.map(item => <ConnectionDecision key={item.id} item={item}
        onChanged={read.refresh} onAccessLost={read.clear} />)}
      {!read.data.items.length && <p role="status">No account requests on this page.</p>}
      <div className="bot-actions">
        {before && <Button variant="outline" onClick={() => setBefore(undefined)}>Newest account requests</Button>}
        {read.data.next_cursor && <Button variant="outline" onClick={() => setBefore(read.data?.next_cursor || undefined)}>Older account requests</Button>}
      </div>
    </>}
  </section>
}

function ConnectionDecision({ item, onChanged, onAccessLost }: {
  item: BotConnectionDecisionView; onChanged: () => void; onAccessLost: () => void
}) {
  const [reviewed, setReviewed] = useState<BotConnectionDecisionView | null>(null)
  const [connectionId, setConnectionId] = useState("")
  const [permissions, setPermissions] = useState(defaultConnectionPermissions)
  const [removeAck, setRemoveAck] = useState(false)
  const write = useBotWrite(onAccessLost), id = useId()
  const choice = reviewed?.choices.find(account => account.id === connectionId)
  const removing = reviewed?.request.action === "remove"
  const stale = Boolean(reviewed && (
    !item.can_decide || reviewed.revision !== item.revision || reviewed.bot_revision !== item.bot_revision
    || (choice && !item.choices.some(account => account.id === choice.id && account.revision === choice.revision))
    || (reviewed.target && (!item.target || item.target.id !== reviewed.target.id || item.target.revision !== reviewed.target.revision))
  ))
  const close = () => setReviewed(null)
  const submit = (decline: boolean) => {
    if (!reviewed || stale || write.busy) return
    let decision: BotConnectionDecisionInput["decision"] | null = null
    if (decline) {
      decision = { action: "decline", revision: reviewed.revision }
    } else if (reviewed.request.action === "remove" && reviewed.target && removeAck) {
      decision = {
        action: "remove", revision: reviewed.revision, bot_revision: reviewed.bot_revision,
        grant_id: reviewed.target.id, grant_revision: reviewed.target.revision, acknowledge_removal: removeAck,
      }
    } else if (reviewed.request.action === "grant" && choice && permissions.acknowledge_access
      && (!reviewed.slack_required || permissions.slack_allowed)) {
      decision = {
        action: "grant", revision: reviewed.revision, bot_revision: reviewed.bot_revision,
        connection_id: choice.id, connection_revision: choice.revision, allowed_tools: choice.allowed_tools,
        ...permissions,
      }
    }
    if (!decision) return
    const accepted = decision
    void write.run(async () => {
      try {
        return await decideBotConnectionDecision({ path: { request_id: reviewed.id }, body: { decision: accepted } })
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) onChanged()
        throw error
      }
    }, () => { close(); onChanged() })
  }
  return <article className="bot-question-item" aria-label={`${item.bot_name}: account ${item.request.action}`}>
    <div className="bot-section-heading"><h3>{item.bot_name} · {item.request.action === "grant" ? "Account access" : "Remove account access"}</h3>
      <span className="bot-state">{item.state}</span></div>
    <p>{item.request.reason}</p><p role="status">{item.status}</p>
    <Dialog open={Boolean(reviewed)} onOpenChange={open => { if (!open && !write.busy) close() }}>
      {item.can_decide && <DialogTrigger asChild><Button variant="outline" onClick={() => {
        setReviewed(item); setConnectionId(""); setPermissions(defaultConnectionPermissions); setRemoveAck(false)
      }}>Review account access</Button></DialogTrigger>}
      {reviewed && <DialogContent className="native-settings-dialog" onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}>
        <DialogHeader><DialogTitle>{removing ? "Remove account access?" : "Give account access?"}</DialogTitle>
          <DialogDescription>{removing
            ? `${reviewed.bot_name} will lose access to ${reviewed.target?.name || "this connection"}. Existing results stay in its history, and actions already sent may finish.`
            : `Choose an account you own for ${reviewed.bot_name}. People using this bot, including through connected bots, can ask it to use this access and may see results in its history.`}</DialogDescription>
        </DialogHeader>
        <div className="ns-fields">
          {removing ? <>
            {reviewed.target && <p>{reviewed.target.name} · Given by {reviewed.target.giver_name}</p>}
            <div className="bot-permission-option bot-sharing-ack">
              <Checkbox id={`${id}-remove`} checked={removeAck} disabled={write.busy || stale}
                onCheckedChange={checked => setRemoveAck(checked === true)} />
              <label htmlFor={`${id}-remove`}>I understand that this removes the connection for everyone using this bot.</label>
            </div>
          </> : <>
            {reviewed.choices.length ? <div className="ns-field"><label id={`${id}-account`}>Your connected account</label>
              <Select value={connectionId} disabled={write.busy || stale} onValueChange={value => {
                setConnectionId(value); setPermissions(defaultConnectionPermissions)
              }}>
                <SelectTrigger aria-labelledby={`${id}-account`}><SelectValue placeholder="Choose your account" /></SelectTrigger>
                <SelectContent>{reviewed.choices.map(account => (
                  <SelectItem key={account.id} value={account.id}>{account.name} · {account.account || account.kind}</SelectItem>
                ))}</SelectContent>
              </Select>
            </div> : <p>No matching account you own is available. Connect it in your personal Connections settings, then refresh this request.</p>}
            {reviewed.choices_truncated && <p role="status">Only the first page of matching accounts is shown. Ask the bot for the exact account if it is missing.</p>}
            {choice && <>
              {choice.endpoint && <p>Server: <code>{choice.endpoint}</code></p>}
              {choice.allowed_tools && <p>Permitted tools: {choice.allowed_tools.join(", ")}</p>}
              <BotConnectionPermissions value={permissions} onChange={setPermissions}
                readOnlyRequired={choice.read_only} approvalRequired={choice.require_approval}
                slackAccount={choice.kind === "slack"} disabled={write.busy || stale} />
            </>}
            {reviewed.slack_required && <p role="status">This request came from Slack. Allow use in Slack to continue it there.</p>}
            <p className="bot-hint">You can remove your grant later, including after losing access to the bot. Account passwords and tokens stay out of chat.</p>
          </>}
          {stale && <p role="alert">This request or account changed. Close this dialog and review its current state.</p>}
          {write.error && <p role="alert">{write.error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={write.busy} onClick={close}>Cancel</Button>
          <Button variant="ghost" disabled={write.busy || stale} onClick={() => submit(true)}>Decline request</Button>
          <Button variant={removing ? "destructive" : "default"} onClick={() => submit(false)}
            disabled={write.busy || stale || (removing ? !reviewed.target || !removeAck
              : !choice || !permissions.acknowledge_access || (reviewed.slack_required && !permissions.slack_allowed))}>
            {write.busy ? "Saving…" : removing ? "Remove access" : "Give access"}
          </Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </article>
}
