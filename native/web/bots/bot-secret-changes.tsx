import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { ApiError } from "../api"
import { decideBotSecretChange, getBotSecretChange, listBotSecretChanges, type BotSecretChangeView } from "../generated/api"
import { SecretValueField } from "./bot-secret-value"
import { botRequestLink, ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

export function BotSecretChangePage({ enabled, route }: { enabled: boolean; route: string }) {
  const heading = useRef<HTMLHeadingElement>(null), link = botRequestLink(route)
  useEffect(() => { document.title = "Bot key request · Moyai"; heading.current?.focus() }, [])
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Bot key request</h1>
      <p>Review a change to a key owned by the bot. Only someone with Can configure can decide.</p></div>
      <Button variant="outline" asChild><a href="#bots">All bots</a></Button></header>
    {!enabled ? <p role="status">Bot key requests require Moyai’s workspace credential broker.</p>
      : link.id ? <SecretChangeDetail requestId={link.id} />
      : <p role="alert">This key request link is invalid. Open the bot’s Secrets settings to find its requests.</p>}
  </section>
}

function SecretChangeDetail({ requestId }: { requestId: number }) {
  const read = useBotRead(`secret-change:${requestId}`, async signal => (
    await getBotSecretChange({ path: { request_id: requestId }, signal })
  ).data, { clearOnError: true })
  return <section className="bot-questions" aria-label="Bot key request">
    <div className="bot-section-heading"><h2>Requested change</h2><Button variant="ghost" onClick={read.refresh}>Refresh request</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      <SecretChangeCard key={read.data.id} item={read.data} onChanged={read.refresh} onAccessLost={read.clear} />
      <Button variant="outline" asChild><a href={`#bots/${read.data.bot_id}/secrets`}>Open Secrets settings</a></Button>
    </>}
  </section>
}

export function BotSecretChangeRequests({ botId, sessionId, onChanged }: { botId: string; sessionId?: string; onChanged: () => void }) {
  const [before, setBefore] = useState<number>()
  const read = useBotRead(`secret-changes:${botId}:${sessionId || "all"}:${before || ""}`, async signal => (
    await listBotSecretChanges({ path: { bot_id: botId }, query: { before, session_id: sessionId }, signal })
  ).data, { clearOnError: true })
  if (sessionId && !read.data?.items.length && !read.error) return null
  return <section className="bot-questions" aria-label="Bot key requests">
    <div className="bot-section-heading"><div><h2>Requests from chat</h2><p>Review bot-owned key changes without putting values into chat.</p></div>
      <Button variant="ghost" onClick={read.refresh}>Refresh requests</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.map(item => <SecretChangeCard key={item.id} item={item}
        onChanged={() => { read.refresh(); onChanged() }} onAccessLost={read.clear} />)}
      {!read.data.items.length && <p role="status">No bot key requests on this page.</p>}
      <div className="bot-actions">{before && <Button variant="outline" onClick={() => setBefore(undefined)}>First page</Button>}
        {read.data.next_cursor && <Button variant="outline" onClick={() => setBefore(read.data!.next_cursor!)}>Older requests</Button>}</div>
    </>}
  </section>
}

function SecretChangeCard({ item, onChanged, onAccessLost }: {
  item: BotSecretChangeView; onChanged: () => void; onAccessLost: () => void
}) {
  const [reviewed, setReviewed] = useState<BotSecretChangeView | null>(null)
  const [value, setValue] = useState(""), [ack, setAck] = useState(false), write = useBotWrite(onAccessLost), id = useId()
  const action = { create: "Add", replace: "Replace", remove: "Remove" }[item.request.action]
  const removing = reviewed?.request.action === "remove"
  const stale = Boolean(reviewed && (!item.can_decide || reviewed.revision !== item.revision || reviewed.bot_revision !== item.bot_revision))
  const close = () => { setValue(""); setReviewed(null) }
  const submit = (decision: "save" | "decline") => {
    if (stale || !reviewed) return
    void write.run(async () => {
      try {
        await decideBotSecretChange({ path: { request_id: reviewed.id }, body: {
          revision: reviewed.revision, bot_revision: reviewed.bot_revision, decision,
          acknowledge_access: decision === "save" && ack,
          value: decision === "save" && !removing ? value : null,
        } })
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) onChanged()
        throw error
      }
    }, () => { close(); onChanged() })
  }
  return <article className="bot-question-item" aria-label={`${action} ${item.request.key}`}>
    <div className="bot-section-heading"><h3>{action} <code>{item.request.key}</code></h3><span className="bot-state">{item.state}</span></div>
    <p>{item.bot_name} · {item.request.reason}</p><p role="status">{item.status}</p>
    <Dialog open={Boolean(reviewed)} onOpenChange={open => { if (!open && !write.busy) close() }}>
      {item.can_decide && <DialogTrigger asChild><Button variant="outline" onClick={() => {
        setReviewed(item); setValue(""); setAck(false)
      }}>Review key change</Button></DialogTrigger>}
      {reviewed && <DialogContent className="native-settings-dialog" onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}>
        <DialogHeader><DialogTitle>{removing ? "Remove" : reviewed.request.action === "replace" ? "Replace" : "Add"} {reviewed.request.key}</DialogTitle>
          <DialogDescription>{removing
            ? "New commands cannot use this key. Commands already running may finish. This does not revoke it at its provider."
            : "This key belongs to the bot and can be used by its work and child sessions. Its value stays out of chat and cannot be revealed after saving."}</DialogDescription></DialogHeader>
        <form className="ns-fields" onSubmit={event => { event.preventDefault(); submit("save") }}>
          {!removing && <SecretValueField value={value} onChange={setValue} replacement={reviewed.request.action === "replace"} disabled={write.busy || stale} autoFocus />}
          <div className="bot-permission-option bot-sharing-ack"><Checkbox id={id} checked={ack} disabled={write.busy || stale} onCheckedChange={checked => setAck(checked === true)} />
            <label htmlFor={id}>I understand this affects everyone allowed to interact with the bot, including through Slack.</label></div>
          {stale && <p role="alert">This request changed. Close this dialog and review its current state.</p>}
          {write.error && <p role="alert">{write.error}</p>}
          <div className="ns-dialog-actions"><Button type="button" variant="outline" disabled={write.busy} onClick={close}>Cancel</Button>
            <Button type="button" variant="ghost" disabled={write.busy || stale} onClick={() => submit("decline")}>Decline request</Button>
            <Button variant={removing ? "destructive" : "default"} disabled={write.busy || stale || !ack || (!removing && !value)}>
              {write.busy ? "Saving…" : removing ? "Remove key" : "Save key"}</Button></div>
        </form>
      </DialogContent>}
    </Dialog>
  </article>
}
