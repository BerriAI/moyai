import { useEffect, useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { closeBotPromise, listBotPromises, redateBotPromise, type BotPromiseClose, type BotPromiseView } from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

const states = {
  open: "Open", delivered: "Delivered", withdrawn: "Withdrawn", unconfirmed: "Unconfirmed",
} satisfies Record<BotPromiseView["state"], string>

export function BotPromises({ botId, accessLost }: { botId: string; accessLost: () => void }) {
  const [state, setState] = useState<BotPromiseView["state"]>("open")
  const [before, setBefore] = useState<string>()
  const [selected, setSelected] = useState<string | null>(null)
  const read = useBotRead(JSON.stringify([botId, state, before]), async signal =>
    (await listBotPromises({ path: { bot_id: botId }, query: { state, before }, signal })).data)
  useEffect(() => { if (!read.data) setSelected(null) }, [Boolean(read.data)])
  const promise = read.data?.items.find(item => item.id === selected)
  return <section className="bot-sharing-note" aria-label="Promises">
    <h2>Promises</h2>
    <p>Ask the bot to record commitments on its tasks. It follows up when they are due, and daily while overdue.
      Unconfirmed commitments close after seven overdue days. Removing a task does not cancel its promises.</p>
    <div className="bot-actions">
      <Select value={state} onValueChange={value => {
        const next = (Object.keys(states) as Array<BotPromiseView["state"]>).find(key => key === value)
        if (next) { setState(next); setBefore(undefined); setSelected(null) }
      }}><SelectTrigger aria-label="Promise state"><SelectValue /></SelectTrigger>
        <SelectContent>{Object.entries(states).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
      </Select>
      <Button variant="outline" onClick={read.refresh}>Refresh promises</Button>
    </div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.length ? <ul className="bot-work-list" aria-label={`${states[state]} promises`}>
        {read.data.items.map(item => <li key={item.id} className="bot-member-row">
          <div><strong>{item.task_key}{item.task_deleted && " · Removed task"}</strong><p>{item.outcome}</p>
            <p>Owed to: {item.owed_to}</p>
            <p>Due <time dateTime={item.due_at}>{new Date(item.due_at).toLocaleString()}</time> · {states[item.state]}</p>
            {item.note && <p>{item.note}</p>}
            {item.state === "open" && item.last_wake_status === "blocked" && <p>The last follow-up was blocked. Check the bot’s access and activity.</p>}
            {item.state === "open" && item.last_wake_status === "paused" && <p>The bot was paused at its last follow-up.</p>}
          </div>
          {item.can_manage && item.state === "open" && <Button variant="outline" onClick={() => setSelected(item.id)}>Manage promise</Button>}
        </li>)}
      </ul> : <p>No {states[state].toLowerCase()} promises{before ? " on this page" : ""}.</p>}
      <div className="bot-actions">
        {before && <Button variant="outline" onClick={() => setBefore(undefined)}>First promises</Button>}
        {read.data.next_before && <Button variant="outline" onClick={() => setBefore(read.data?.next_before ?? undefined)}>Next promises</Button>}
      </div>
    </>}
    <Dialog open={Boolean(promise)} onOpenChange={open => { if (!open) setSelected(null) }}>
      <DialogContent className="native-settings-dialog">
        <DialogHeader><DialogTitle>Manage promise</DialogTitle><DialogDescription>
          Record delivery evidence, withdraw the commitment, or move its deadline with an explanation.
        </DialogDescription></DialogHeader>
        {promise && <PromiseForm key={promise.id} promise={promise} refresh={read.refresh}
          close={() => setSelected(null)} changed={() => { setSelected(null); read.refresh() }}
          accessLost={() => { read.clear(); accessLost() }} />}
      </DialogContent>
    </Dialog>
  </section>
}

function localDate(value: string) {
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function PromiseForm({ promise, refresh, close, changed, accessLost }: {
  promise: BotPromiseView; refresh: () => void; close: () => void; changed: () => void; accessLost: () => void
}) {
  const id = useId(), write = useBotWrite(accessLost)
  const [version, setVersion] = useState(promise.version)
  const [action, setAction] = useState<BotPromiseClose["state"] | "redate">("delivered")
  const [note, setNote] = useState(""), [due, setDue] = useState(() => localDate(promise.due_at))
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID())
  const stale = version !== promise.version || promise.state !== "open" || !promise.can_manage
  const edit = () => setRequestKey(crypto.randomUUID())
  return <form className="bot-form-fields" onSubmit={event => {
    event.preventDefault()
    const path = { bot_id: promise.bot_id, promise_id: promise.id }
    const body = { version, request_key: requestKey, note: note.trim() }
    void write.run(() => action === "redate"
      ? redateBotPromise({ path, body: { ...body, due_at: new Date(due).toISOString() } })
      : closeBotPromise({ path, body: { ...body, state: action } }), changed)
  }}>
    <p>{promise.task_key} · {promise.outcome}</p>
    <p>Owed to: {promise.owed_to}</p>
    <p>Current deadline: {new Date(promise.due_at).toLocaleString()} · {promise.redates} of 3 deadline changes used.</p>
    {stale && <p role="alert">This promise changed. Your draft is preserved.
      {promise.state === "open" && promise.can_manage && <Button type="button" variant="outline" onClick={() => {
        setVersion(promise.version); setDue(localDate(promise.due_at)); edit()
      }}>Use current version</Button>}</p>}
    <Select value={action} onValueChange={value => {
      if (value === "delivered" || value === "withdrawn" || value === "redate") { setAction(value); edit() }
    }}><SelectTrigger aria-label="Promise action"><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value="delivered">Mark delivered</SelectItem><SelectItem value="withdrawn">Withdraw promise</SelectItem>
        <SelectItem value="redate" disabled={promise.redates >= 3}>Change deadline</SelectItem></SelectContent>
    </Select>
    {action === "redate" ? <label htmlFor={`${id}-due`}>New deadline (your local time)
      <Input id={`${id}-due`} type="datetime-local" required value={due} onChange={event => { setDue(event.target.value); edit() }} />
    </label> : <p>{action === "delivered" ? "Confirm that the promised outcome happened and record the evidence."
      : "Withdraw this commitment with a reason."} Closing is final and stops future follow-ups.</p>}
    <label htmlFor={`${id}-note`}>{action === "delivered" ? "Delivery evidence" : "Reason"}
      <Textarea id={`${id}-note`} required maxLength={4000} value={note} onChange={event => { setNote(event.target.value); edit() }} />
    </label>
    {write.error && <p role="alert">{write.error} <Button type="button" variant="outline" onClick={refresh}>Refresh promise</Button></p>}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={close}>Cancel</Button>
      <Button disabled={write.busy || stale || !note.trim() || (action === "redate" && (!due || promise.redates >= 3))}>
        {write.busy ? "Saving…" : action === "redate" ? "Change deadline" : action === "delivered" ? "Confirm delivery" : "Withdraw promise"}
      </Button></div>
  </form>
}
