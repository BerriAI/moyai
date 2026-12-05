import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { getBotModels, setBotModels, type BotModels, type BotModelsEdit, type BotSummary } from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

export function BotModelsPage({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${bot.id}:models`, async signal => (await getBotModels({ path: { bot_id: bot.id }, signal })).data)
  return read.data
    ? <><ReadNotice error={read.error} retry={read.refresh} /><ModelsForm initial={read.data}
      onChanged={() => { read.refresh(); onChanged() }} onAccessLost={onAccessLost} /></>
    : <ReadState error={read.error} retry={read.refresh} />
}

function ModelsForm({ initial, onChanged, onAccessLost }: {
  initial: BotModels; onChanged: () => void; onAccessLost: () => void
}) {
  const toDraft = (value: BotModels): BotModelsEdit => ({
    revision: value.revision, coordinator_model: value.coordinator_model, child_model: value.child_model,
  })
  const [draft, setDraft] = useState(() => toDraft(initial)), [saved, setSaved] = useState(false)
  const write = useBotWrite(onAccessLost), id = useId()
  const stale = initial.revision !== draft.revision
  const enabled = initial.available_models.includes(draft.coordinator_model)
    && (draft.child_model === null || initial.available_models.includes(draft.child_model))
  const choices = (selected: string | null) => <>
    {selected !== null && !initial.available_models.includes(selected)
      && <SelectItem value={`model:${selected}`} disabled>{selected} (unavailable)</SelectItem>}
    {initial.available_models.map(model => <SelectItem key={model} value={`model:${model}`}>{model}</SelectItem>)}
  </>
  return <form className="bot-general-form" onSubmit={event => {
    event.preventDefault()
    void write.run(() => setBotModels({ path: { bot_id: initial.bot_id }, body: draft }), ({ data }) => {
      setDraft(toDraft(data)); setSaved(true); onChanged()
    })
  }}>
    <p>Choose how this bot coordinates work and which model its new sessions use.</p>
    <div className="bot-form-fields">
      <div className="ns-field">
        <label id={`${id}-coordinator`}>Coordinator model</label>
        <Select value={`model:${draft.coordinator_model}`} onValueChange={value => {
          setDraft({ ...draft, coordinator_model: value.slice(6) }); setSaved(false)
        }}>
          <SelectTrigger aria-labelledby={`${id}-coordinator`} aria-describedby={`${id}-coordinator-hint`}><SelectValue /></SelectTrigger>
          <SelectContent>{choices(draft.coordinator_model)}</SelectContent>
        </Select>
        <p id={`${id}-coordinator-hint`} className="bot-hint">Used for new messages in the bot’s main chat and Slack threads. Accepted work keeps its original model.</p>
      </div>
      <div className="ns-field">
        <label id={`${id}-child`}>New session model</label>
        <Select value={draft.child_model === null ? "inherit" : `model:${draft.child_model}`} onValueChange={value => {
          setDraft({ ...draft, child_model: value === "inherit" ? null : value.slice(6) }); setSaved(false)
        }}>
          <SelectTrigger aria-labelledby={`${id}-child`} aria-describedby={`${id}-child-hint`}><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="inherit">Same as coordinator</SelectItem>{choices(draft.child_model)}</SelectContent>
        </Select>
        <p id={`${id}-child-hint`} className="bot-hint">Captured when a request is accepted, then used for sessions started by that request. Existing sessions keep their model.</p>
      </div>
    </div>
    {!enabled && <p role="alert">A selected model is no longer enabled. Choose available models before saving.</p>}
    {stale && <p role="status">This bot has changed. Your draft is preserved. <Button type="button" variant="outline" onClick={() => {
      setDraft(toDraft(initial)); setSaved(false)
    }}>Load latest models</Button></p>}
    {write.error && <p role="alert">{write.error}</p>}
    <div className="bot-actions"><Button disabled={write.busy || stale || !enabled}>{write.busy ? "Saving…" : "Save models"}</Button>
      {saved && <span role="status">Saved</span>}</div>
  </form>
}
