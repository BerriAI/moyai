import { useEffect, useId, useRef, useState } from "react"
import { CalendarClock, Plus, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  createProductAutomation, getProductAutomationPreview, listProductAutomationHistory,
  listProductAutomations, migrateProductAutomation, runProductAutomation, setProductAutomationState,
  updateProductAutomation, getBotAutomationPolicy, setBotAutomationPolicy, type BotSummary, type ProductAutomationDefinition,
  type ProductAutomationPreview, type ProductAutomationInventory, type ProductAutomationSummary,
} from "../generated/api"
import { TimingFields } from "../automations/product-automations"
import { automationDefaultSchedule, automationTiming } from "../automations/automation-helpers.js"
import { AutomationRequestKeys, automationBlocker } from "../automations/product-automation-data"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import { BotScheduleProposals } from "./bot-schedule-proposals"

function status(row: ProductAutomationSummary) {
  if (!row.native) return "Paused"
  if (row.native.state === "deleted") return "Removed"
  if (row.native.sync_state === "blocked") return "Needs attention"
  if (row.native.sync_state !== "ready") return "Saving"
  return row.native.state === "active" ? "Enabled" : "Paused"
}

export function BotAutomationsPage({ bot }: { bot: BotSummary }) {
  const [pages, setPages] = useState(1), [search, setSearch] = useState(""), [filter, setFilter] = useState("current")
  const [selected, setSelected] = useState<string | null>(null)
  const read = useBotRead(`${bot.id}:automations:${pages}`, async signal => {
    let result: ProductAutomationInventory | undefined, offset = 0
    for (let page = 0; page < pages; page++) {
      const { data } = await listProductAutomations({ query: { bot_id: bot.id, limit: 50, offset }, signal })
      result = { ...data, automations: [...(result?.automations ?? []), ...data.automations] }
      if (data.next_offset === null) break
      offset = data.next_offset
    }
    return result!
  })
  useEffect(() => { if (!read.data) setSelected(null) }, [Boolean(read.data)])
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const rows = read.data.automations.filter(row => row.name.toLowerCase().includes(search.toLowerCase())
    && (filter === "removed" ? row.native?.state === "deleted" : row.native?.state !== "deleted"))
  return <div className="product-automations">
    <p className="ns-help">Send scheduled instructions to {bot.name}. Runs use the bot’s current accounts, models and conversation, including after a restart.</p>
    <p className="ns-help">Pausing or archiving the bot skips occurrences. Missed work is not replayed when it resumes.</p>
    <BotAutomationPolicy key={bot.id} bot={bot} onAccessLost={read.clear} />
    <BotScheduleProposals key={`proposals:${bot.id}`} botId={bot.id} onSaved={read.refresh} onAccessLost={read.clear} />
    <ReadNotice error={read.error} retry={read.refresh} />
    <div className="ns-toolbar">
      <Input type="search" aria-label="Search bot automations" placeholder="Search automations…" value={search} onChange={event => setSearch(event.target.value)} />
      <Select value={filter} onValueChange={setFilter}><SelectTrigger aria-label="Automation filter"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="current">Current</SelectItem><SelectItem value="removed">Removed</SelectItem></SelectContent>
      </Select>
      <Button variant="outline" onClick={read.refresh}><RefreshCw size={16} />Refresh</Button>
      <Button onClick={() => setSelected("new")}><Plus size={16} />Create automation</Button>
    </div>
    <div className="ns-records">{rows.map(row => <article className="ns-record" key={row.id}>
      <CalendarClock className="ns-record-icon" aria-hidden="true" />
      <div className="ns-record-copy"><div className="ns-record-title"><h2>{row.name}</h2><span className="ns-badge">{status(row)}</span></div>
        {row.triggers.map(trigger => trigger.schedule && <p key={trigger.id}>{automationTiming(trigger.schedule)}</p>)}
        {row.native?.last_error && <p role="status">{row.native.last_error}</p>}
      </div>
      <Button variant="outline" onClick={() => setSelected(row.id)}>Manage<span className="visually-hidden"> {row.name}</span></Button>
    </article>)}</div>
    {!rows.length && <div className="ns-empty"><h2>{search ? "No matching automations" : filter === "removed" ? "No removed automations" : "No automations yet"}</h2>
      <p>{search ? "Try another name." : "Create a schedule for work this bot should repeat."}</p>
      {search && <Button variant="outline" onClick={() => setSearch("")}>Clear search</Button>}
    </div>}
    {read.data.next_offset !== null && <Button variant="outline" onClick={() => setPages(value => value + 1)}>Load more</Button>}
    {selected && <BotAutomationDialog key={selected} bot={bot} identity={selected === "new" ? undefined : selected}
      onClose={() => setSelected(null)} onSaved={read.refresh} onAccessLost={() => { setSelected(null); read.clear() }} />}
  </div>
}

function BotAutomationPolicy({ bot, onAccessLost }: { bot: BotSummary; onAccessLost: () => void }) {
  const id = useId()
  const read = useBotRead(`${bot.id}:automation-policy`, async signal => (
    await getBotAutomationPolicy({ path: { bot_id: bot.id }, signal })
  ).data, { clearOnError: true })
  const write = useBotWrite(() => { read.clear(); onAccessLost() })
  const [saved, setSaved] = useState("")
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const policy = read.data
  return <section className="ns-record" aria-label="Automation approvals">
    <div className="ns-record-copy">
      <label htmlFor={id}>Auto-approve automations</label>
      <p id={`${id}-help`}>Allow this bot to create, enable, edit, pause and remove its schedules without approval cards, including during scheduled runs. Direct chat requests still require Can configure.</p>
      <p>Turning this off requires approval for new chat changes. Existing schedules keep running. Changing this setting invalidates work admitted under the previous policy.</p>
      {write.error && <p role="alert">{write.error} <Button variant="outline" size="sm" onClick={read.refresh}>Reload policy</Button></p>}
      {saved && <p role="status">{saved}</p>}
    </div>
    <Switch id={id} aria-describedby={`${id}-help`} checked={policy.auto_approve} disabled={write.busy}
      onCheckedChange={auto_approve => { void write.run(async () => (
        await setBotAutomationPolicy({ path: { bot_id: bot.id }, body: { revision: policy.revision, auto_approve } })
      ).data, result => { setSaved(result.auto_approve ? "Auto-approve enabled." : "Approval required for new chat changes."); read.refresh() }) }} />
  </section>
}

function BotAutomationDialog({ bot, identity, onClose, onSaved, onAccessLost }: {
  bot: BotSummary; identity?: string; onClose: () => void; onSaved: () => void; onAccessLost: () => void
}) {
  const [edit, setEdit] = useState(!identity), [remove, setRemove] = useState(false)
  const [notice, setNotice] = useState(""), [runSession, setRunSession] = useState<string | null>(null)
  const read = useBotRead(`${bot.id}:automation:${identity ?? "new"}`, async signal => {
    if (!identity) return null
    const { data } = await getProductAutomationPreview({ path: { identity }, signal })
    if (data.definition.bot_id !== bot.id) throw new Error("This automation belongs to another bot.")
    return data
  }, { clearOnError: true })
  const keys = useRef(new AutomationRequestKeys()), opener = useRef(document.activeElement)
  const write = useBotWrite(onAccessLost)
  const preview = read.data
  const ready = preview?.native?.sync_state === "ready"
  const disabled = write.busy || Boolean(identity && !preview)
  async function change(action: "enable" | "pause" | "retire" | "run") {
    if (!identity || !preview) return
    const body = { revision: preview.revision, request_key: keys.current.forIntent(action, { revision: preview.revision }) }
    await write.run(async () => {
      if (action === "run") {
        const { data } = await runProductAutomation({ path: { identity }, body })
        return data.session_id ?? null
      }
      if (action === "enable" && !preview.native) await migrateProductAutomation({ path: { identity }, body: { ...body, activate: true } })
      else await setProductAutomationState({ path: { identity, action }, body })
      return null
    }, session => {
      keys.current.complete(); setRemove(false); setRunSession(session)
      setNotice(action === "run" ? "Message queued in the bot’s conversation." : action === "retire" ? "Automation removed. Recorded history is retained." : action === "pause" ? "Future work paused. Already admitted work is retained." : "Automation enabled. Waiting for schedule confirmation.")
      read.refresh(); onSaved()
    })
  }
  return <Dialog open onOpenChange={open => { if (!open && !write.busy) onClose() }}>
    <DialogContent className="native-settings-dialog pa-dialog" onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}
      onInteractOutside={event => { if (write.busy) event.preventDefault() }}
      onCloseAutoFocus={event => { event.preventDefault(); if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus() }}>
      <DialogHeader><DialogTitle>{edit ? identity ? "Edit automation" : "Create automation" : preview?.definition.name || "Manage automation"}</DialogTitle>
        <DialogDescription>{edit ? "Save a paused schedule, then enable it when ready. Editing an enabled automation pauses future work." : "Schedule changes require Can configure. Conversation and run history require Can use."}</DialogDescription>
      </DialogHeader>
      {identity && !preview ? <ReadState error={read.error} retry={read.refresh} /> : edit
        ? <BotAutomationForm bot={bot} preview={preview ?? undefined} busy={write.busy} onCancel={() => identity ? setEdit(false) : onClose()}
          onSave={(definition, revision) => write.run(async () => {
            const body = { definition, revision, request_key: keys.current.forIntent("save", { definition, revision }) }
            return identity ? updateProductAutomation({ path: { identity }, body }) : createProductAutomation({ body })
          }, () => { keys.current.complete(); onSaved(); if (identity) { setEdit(false); read.refresh(); setNotice("Saved paused. Enable this schedule when ready.") } else onClose() })} />
        : preview && <>
          <p>{preview.definition.triggers.map(trigger => trigger.schedule ? automationTiming(trigger.schedule) : "").join(" · ")}</p>
          <p className="ns-badge">{preview.native?.state === "deleted" ? "Removed" : !preview.native ? "Paused" : preview.native.sync_state !== "ready" ? "Waiting for schedule confirmation" : preview.native.state === "active" ? "Enabled" : "Paused"}</p>
          <details><summary>Scheduled instructions</summary><pre className="bot-automation-prompt">{preview.definition.prompt}</pre></details>
          {preview.blockers.length > 0 && <ul className="pa-blockers">{preview.blockers.map(code => <li key={code}>{automationBlocker(code)}</li>)}</ul>}
          {preview.native?.last_error && <p role="alert">{preview.native.last_error}</p>}
          <div className="ns-row-actions">
            {preview.native?.state !== "deleted" && <>
              <Button variant="outline" disabled={disabled} onClick={() => { setEdit(true); setNotice("") }}>Edit</Button>
              {preview.native?.state === "active" ? <Button variant="outline" disabled={disabled} onClick={() => void change("pause")}>Pause</Button>
                : <Button disabled={disabled || !preview.supported || Boolean(preview.native && !ready)} onClick={() => void change("enable")}>Enable automation</Button>}
              {bot.permissions.can_use && preview.capabilities.run && <Button variant="outline" disabled={disabled || !ready || !preview.supported} onClick={() => void change("run")}>Run now</Button>}
              {preview.native && <Button variant="outline" disabled={disabled} onClick={() => setRemove(true)}>Remove</Button>}
            </>}
            <Button variant="outline" disabled={disabled} onClick={read.refresh}><RefreshCw size={16} />Refresh</Button>
          </div>
          {remove && <div className="pa-confirm" role="group" aria-label="Remove automation"><h3>Remove this automation?</h3>
            <p>Future scheduling stops. Already admitted work and recorded history are retained.</p>
            <div className="ns-row-actions"><Button variant="outline" disabled={disabled} onClick={() => setRemove(false)}>Cancel</Button>
              <Button disabled={disabled} onClick={() => void change("retire")}>Remove automation</Button></div></div>}
          {bot.permissions.can_use && <BotAutomationHistory key={`${identity}:${preview.revision}:${runSession}`} identity={identity!} />}
        </>}
      {write.error && <p role="alert">{write.error}</p>}
      {notice && <p role="status">{notice} {runSession && <a href={`#${runSession}`} className="ns-link" onClick={onClose}>Open conversation</a>}</p>}
    </DialogContent>
  </Dialog>
}

function BotAutomationForm({ bot, preview, busy, onCancel, onSave }: {
  bot: BotSummary; preview?: ProductAutomationPreview; busy: boolean; onCancel: () => void
  onSave: (definition: ProductAutomationDefinition, revision: number) => Promise<void>
}) {
  const id = useId()
  const [revision, setRevision] = useState(preview?.revision ?? 0)
  const [definition, setDefinition] = useState<ProductAutomationDefinition>(() => preview?.definition ?? {
    name: "", prompt: "", bot_id: bot.id, kind: "task", visibility: "private", session_id: null,
    attention_mode: "focused", attention_sources: [], connection_ids: [], model: "", mode: "modal", harness: "pydantic-v1",
    repo_url: "", github_repository_id: null, gitlab_project_id: null, environment_id: "none", plugins: [], metadata: {},
    queue_events: false, max_runs_per_hour: 50, self_management: { instructions: false, schedule: false },
    triggers: [{ id: crypto.randomUUID(), event: null, schedule: { ...automationDefaultSchedule(), cron: "", run_at: null } }],
  })
  const stale = revision !== (preview?.revision ?? 0)
  const reset = () => {
    if (!preview) return
    setRevision(preview.revision)
    setDefinition(preview.definition)
  }
  return <form className="ns-fields" onSubmit={event => { event.preventDefault(); if (!busy && !stale) void onSave(definition, revision) }}>
    {stale && <p role="alert">This automation changed while you were editing. Your draft is preserved.
      <Button type="button" variant="outline" disabled={busy} onClick={reset}>Load current version</Button></p>}
    <div className="ns-field"><label htmlFor={`${id}-name`}>Name</label><Input id={`${id}-name`} autoFocus required minLength={2} maxLength={100} disabled={busy}
      value={definition.name} onChange={event => setDefinition({ ...definition, name: event.target.value })} placeholder="Weekday release check" /></div>
    <div className="ns-field"><label htmlFor={`${id}-prompt`}>Instructions</label><Textarea id={`${id}-prompt`} required minLength={3} maxLength={500000} rows={4} disabled={busy}
      value={definition.prompt} onChange={event => setDefinition({ ...definition, prompt: event.target.value })} placeholder="Check the release and tell us what needs attention." /></div>
    {definition.triggers.map((trigger, index) => trigger.schedule && <fieldset key={trigger.id}><legend>Schedule {index + 1}</legend>
      <TimingFields timing={trigger.schedule} label={`Schedule ${index + 1}`} disabled={busy} onChange={schedule => setDefinition({
        ...definition, triggers: definition.triggers.map(item => item.id === trigger.id ? { ...item, schedule } : item),
      })} />
    </fieldset>)}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button><Button disabled={busy || stale}>{busy ? "Saving…" : "Save paused"}</Button></div>
  </form>
}

function BotAutomationHistory({ identity }: { identity: string }) {
  const read = useBotRead(`bot-automation-history:${identity}`, async signal => (
    await listProductAutomationHistory({ path: { identity }, query: { limit: 20 }, signal })
  ).data)
  return <section><h3>Recent runs</h3><ReadNotice error={read.error} retry={read.refresh} />
    {!read.data ? <p role="status">Loading run history…</p> : !read.data.history.length ? <p>No runs yet.</p>
      : <ul className="bot-automation-history">{read.data.history.map(row => <li key={row.occurrence}>
        <time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString()}</time> · {row.status}
        {row.session_id && <> · <a className="ns-link" href={`#${row.session_id}`}>Open conversation</a></>}
        {row.detail && <p>{row.detail}</p>}
      </li>)}</ul>}
  </section>
}
