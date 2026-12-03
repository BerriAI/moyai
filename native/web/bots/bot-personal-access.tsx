import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ApiError } from "../api"
import {
  declineBotRequestedSecret, getBotSecretRequest, giveBotRequestedSecret, listBotSecretGrants, listBotSecretRequests,
  listGivenBotSecrets, revokeBotSecretGrant,
  type BotSecretAccess, type BotSecretRequestView,
} from "../generated/api"
import { botRequestLink, ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import { GivenBotConnections } from "./bot-connection-grants"
import { BotConnectionRequests } from "./bot-connection-decisions"

export function BotPersonalAccessPage({ enabled, route }: { enabled: boolean; route: string }) {
  const heading = useRef<HTMLHeadingElement>(null)
  const { present, id: requestId } = botRequestLink(route)
  useEffect(() => { document.title = "Personal bot access · Moyai"; heading.current?.focus() }, [])
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Personal bot access</h1>
      <p>Review requests addressed to you and take back access you gave.</p></div>
      <Button variant="outline" asChild><a href={present ? "#bots/personal-access" : "#bots"}>
        {present ? "All personal access" : "All bots"}</a></Button></header>
    {!present && <><BotConnectionRequests /><GivenBotConnections /></>}
    {enabled ? !present ? <><BotPersonalAccessRequests /><BotPersonalSecretGrants /></>
      : requestId ? <PersonalAccessRequestDetail requestId={requestId} />
      : <p role="alert">This access request link is invalid. Open All personal access to find your requests.</p>
      : <p role="status">Personal access sharing is available in workspace installations. You can manage this bot’s own secrets in its settings.</p>}
  </section>
}

function PersonalAccessRequestDetail({ requestId }: { requestId: number }) {
  const read = useBotRead(`secret-request:${requestId}`, async signal => (
    await getBotSecretRequest({ path: { request_id: requestId }, signal })
  ).data, { clearOnError: true })
  return <section className="bot-questions" aria-label="Personal access request">
    <div className="bot-section-heading"><div><h2>Access request for you</h2>
      <p>Only the original requester can review this. Opening this link does not give access.</p></div>
      <Button type="button" variant="ghost" onClick={read.refresh}>Refresh request</Button></div>
    {read.data ? <><ReadNotice error={read.error} retry={read.refresh} />
      <PersonalAccessRequest item={read.data} onChanged={read.refresh} onAccessLost={read.clear} /></>
      : <ReadState error={read.error} retry={read.refresh} />}
  </section>
}

export function BotPersonalAccessRequests({ sessionId }: { sessionId?: string }) {
  const [before, setBefore] = useState<number>()
  const read = useBotRead(`secret-requests:${sessionId || "all"}:${before || ""}`, async signal => (
    await listBotSecretRequests({ query: { session_id: sessionId, before }, signal })
  ).data, { clearOnError: true })
  if (sessionId && !read.data?.items.length && !read.error) return null
  return <section className="bot-questions" aria-label="Personal access requests">
    <div className="bot-section-heading"><div><h2>Access requests for you</h2>
      <p>Only you can give your personal secret. The bot can keep working while you decide.</p></div>
      <Button type="button" variant="ghost" onClick={read.refresh}>Refresh requests</Button></div>
    <ReadNotice error={read.error} retry={read.refresh} />
    {read.data?.items.map(item => <PersonalAccessRequest key={item.id} item={item}
      onChanged={read.refresh} onAccessLost={read.clear} />)}
    {read.data && !read.data.items.length && <p role="status">No personal access requests on this page.</p>}
    <div className="bot-actions">
      {before && <Button variant="outline" onClick={() => setBefore(undefined)}>Newest requests</Button>}
      {read.data?.next_cursor && <Button variant="outline" onClick={() => setBefore(read.data?.next_cursor || undefined)}>Older requests</Button>}
    </div>
  </section>
}

function PersonalAccessRequest({ item, onChanged, onAccessLost }: {
  item: BotSecretRequestView; onChanged: () => void; onAccessLost: () => void
}) {
  const [reviewed, setReviewed] = useState<BotSecretRequestView | null>(null)
  const [secretId, setSecretId] = useState(""), [ack, setAck] = useState(false), [slack, setSlack] = useState(false)
  const write = useBotWrite(onAccessLost), id = useId()
  const choice = reviewed?.choices.find(choice => choice.id === secretId)
  const stale = Boolean(reviewed && (
    reviewed.revision !== item.revision || reviewed.bot_revision !== item.bot_revision || !item.can_decide
    || (choice && !item.choices.some(current => current.id === choice.id && current.revision === choice.revision))
  ))
  async function mutate<T>(call: () => Promise<T>) {
    try { return await call() }
    catch (error) { if (error instanceof ApiError && error.status === 409) onChanged(); throw error }
  }
  const done = () => { setReviewed(null); onChanged() }
  return <article className="bot-question-item" aria-label={`${item.bot_name}: ${item.capability.name}`}>
    <strong>{item.bot_name} · {item.capability.name}</strong><p>{item.reason}</p><p role="status">{item.status}</p>
    <Dialog open={Boolean(reviewed)} onOpenChange={open => { if (!open && !write.busy) setReviewed(null) }}>
      {item.can_decide && <DialogTrigger asChild><Button type="button" variant="outline" onClick={() => {
        setReviewed(item); setSecretId(""); setAck(false); setSlack(false)
      }}>Review personal access</Button></DialogTrigger>}
      <DialogContent className="native-settings-dialog" onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}>
        <DialogHeader><DialogTitle>Give personal access?</DialogTitle>
          <DialogDescription>This lets {reviewed?.bot_name} use a secret you own. People using this bot can ask it to use this access and may see results saved in its shared history.</DialogDescription></DialogHeader>
        <div className="ns-fields">
          {reviewed?.choices.length ? <div className="ns-field"><label id={`${id}-secret`}>Your secret</label>
            <Select value={secretId} onValueChange={value => { setSecretId(value); setAck(false); setSlack(false) }}>
              <SelectTrigger aria-labelledby={`${id}-secret`}><SelectValue placeholder="Choose your secret" /></SelectTrigger>
              <SelectContent>{reviewed.choices.map(choice => <SelectItem value={choice.id} key={choice.id}>{choice.label}</SelectItem>)}</SelectContent>
            </Select></div> : <p>No matching saved personal secret is available. Add it in your personal Secrets settings, then refresh this request.</p>}
          {reviewed?.choices_truncated && <p role="status">Only the first page of matching secrets is shown. Manage older entries in your personal Secrets settings if the key you need is missing.</p>}
          <div className="bot-permission-option"><Checkbox id={`${id}-slack`} checked={slack} onCheckedChange={value => setSlack(value === true)} />
            <label htmlFor={`${id}-slack`}><strong>Allow use in Slack</strong><span>Results may be visible to everyone in enabled channels or DMs. {reviewed?.slack_required && "Required because this request came from Slack."}</span></label></div>
          <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} />
            <label htmlFor={`${id}-ack`}>I understand that people using this bot can ask it to use my secret and see results saved in its history.</label></div>
          <p className="bot-hint">You can remove this grant later, including after losing access to the bot. Removal does not erase results already saved or sent.</p>
          {stale && <p role="alert">This request or secret changed. Close this dialog and review the current request.</p>}
          {write.error && <p role="alert">{write.error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={write.busy} onClick={() => setReviewed(null)}>Cancel</Button>
          <Button type="button" variant="outline" disabled={write.busy || stale || !reviewed} onClick={() => {
            if (reviewed) void write.run(() => mutate(() => declineBotRequestedSecret({
              path: { request_id: reviewed.id }, body: { revision: reviewed.revision },
            })), done)
          }}>Decline</Button>
          <Button type="button" disabled={write.busy || stale || !choice || !ack || Boolean(reviewed?.slack_required && !slack)}
            onClick={() => {
              if (reviewed && choice) void write.run(() => mutate(() => giveBotRequestedSecret({
                path: { request_id: reviewed.id }, body: {
                  revision: reviewed.revision, bot_revision: reviewed.bot_revision, secret_id: choice.id,
                  secret_revision: choice.revision, acknowledge_access: ack, slack_allowed: slack,
                },
              })), done)
            }}>{write.busy ? "Saving…" : "Give access"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </article>
}

export function BotPersonalSecretGrants({ botId }: { botId?: string }) {
  const [after, setAfter] = useState<string>()
  const read = useBotRead(`secret-grants:${botId || "given"}:${after || ""}`, async signal => {
    if (!botId) return (await listGivenBotSecrets({ query: { after }, signal })).data
    const { data } = await listBotSecretGrants({ path: { bot_id: botId }, signal })
    if (!Array.isArray(data)) throw new Error("Secret access could not be loaded. Try refreshing.")
    return { items: data, next_cursor: null }
  }, { clearOnError: true })
  return <section className="bot-questions" aria-label={botId ? "Granted personal secrets" : "Access you gave"}>
    <div className="bot-section-heading"><div><h2>{botId ? "Personal secrets" : "Access you gave"}</h2>
      <p>{botId ? "References to personal secrets people gave this bot." : "These grants remain yours to remove even if you no longer belong to the bot."}</p></div>
      <Button type="button" variant="ghost" onClick={read.refresh}>Refresh access</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.map(item => <PersonalSecretGrant key={item.id} item={item} showBot={!botId}
        onChanged={read.refresh} onAccessLost={read.clear} />)}
      {!read.data.items.length && <p role="status">No personal secret grants on this page.</p>}
      <div className="bot-actions">{after && <Button variant="outline" onClick={() => setAfter(undefined)}>First page</Button>}
        {read.data.next_cursor && <Button variant="outline" onClick={() => setAfter(read.data?.next_cursor || undefined)}>More grants</Button>}</div>
    </>}
  </section>
}

function PersonalSecretGrant({ item, showBot, onChanged, onAccessLost }: {
  item: BotSecretAccess; showBot: boolean; onChanged: () => void; onAccessLost: () => void
}) {
  const [removing, setRemoving] = useState<BotSecretAccess | null>(null)
  const write = useBotWrite(onAccessLost)
  const removable = removing && item.can_revoke && item.revision === removing.revision ? removing : null
  return <Dialog open={Boolean(removable)} onOpenChange={open => { if (!open && !write.busy) setRemoving(null) }}>
    <div className="bot-member-row">
      <div><strong>{item.label}</strong>{showBot && <p>Bot: {item.bot_id}</p>}<p>{item.slack_allowed ? "Web and Slack" : "Web only"} · {item.status}</p></div>
      {item.can_revoke && <DialogTrigger asChild><Button type="button" variant="outline" onClick={() => setRemoving(item)}>Remove access</Button></DialogTrigger>}
    </div>
    <DialogContent className="native-settings-dialog"><DialogHeader><DialogTitle>Remove personal access?</DialogTitle>
      <DialogDescription>The bot will lose access to {removing?.label}. Existing results remain in its history, and an action already sent may finish.</DialogDescription></DialogHeader>
      {write.error && <p role="alert">{write.error}</p>}
      <DialogFooter><Button variant="outline" disabled={write.busy} onClick={() => setRemoving(null)}>Cancel</Button>
        <Button disabled={write.busy} onClick={() => {
          if (removable) void write.run(() => revokeBotSecretGrant({
            path: { bot_id: removable.bot_id, grant_id: removable.id }, body: { revision: removable.revision },
          }), () => { setRemoving(null); onChanged() })
        }}>Remove grant</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
