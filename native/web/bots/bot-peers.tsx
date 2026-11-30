import { useId, useRef, useState } from "react"
import { Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { addBotPeer, listBotPeers, revokeBotPeer, type BotPeer, type BotPeerChoice, type BotPeersView, type BotSummary } from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

export function BotPeersPanel({ bot, incoming = false, onChanged, onAccessLost }: {
  bot: BotSummary; incoming?: boolean; onChanged: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${bot.id}:peers`, async signal => (await listBotPeers({ path: { bot_id: bot.id }, signal })).data)
  const [adding, setAdding] = useState(false), [removing, setRemoving] = useState<BotPeer | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null), write = useBotWrite(onAccessLost)
  const refresh = () => { read.refresh(); onChanged() }
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const access = read.data, rows = incoming ? access.incoming : access.outgoing
  const removable = removing && rows.find(row => row.id === removing.id && row.can_revoke)
  return <section className="bot-peer-section" aria-label={incoming ? "Bots with access" : "Your bots"}>
    <ReadNotice error={read.error} retry={read.refresh} />
    <div className="bot-section-heading"><div><h2>{incoming ? "Bots with access" : "Your bots"}</h2>
      <p>{incoming ? "These bots can read this bot’s web conversations and send it work." : "Let this bot read and message another bot you created."}</p></div>
      {!incoming && access.can_add && <Button variant="outline" onClick={event => { trigger.current = event.currentTarget; setAdding(true) }}><Plus />Add bot</Button>}
    </div>
    {rows.length ? <div className="bot-member-list">{rows.map(row => <div className="bot-member-row" key={row.id}>
      <div><strong>{incoming ? row.source_name : row.target_name}</strong><p>Read conversations and send work · Web only</p></div>
      <span className="bot-state">{row.state === "available" ? "Access granted" : "Paused"}</span>
      {row.can_revoke && <Button variant="outline" size="sm" onClick={event => { trigger.current = event.currentTarget; setRemoving(row) }}>Remove bot access</Button>}
    </div>)}</div> : <p className="bot-hint">{incoming ? "No other bots have access." : "No bots granted. Your personal bot access is kept separate."}</p>}
    <p className="bot-hint">Everyone who can use the source bot can reach its granted bots through web chat. Sharing it later keeps these grants. Archiving either bot removes the grant; unarchiving does not restore it.</p>
    <Dialog open={adding && access.can_add && !incoming} onOpenChange={setAdding}>
      <DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus() }}>
        <DialogHeader><DialogTitle>Give access to another bot</DialogTitle><DialogDescription>Review the existing conversations and audience before granting access.</DialogDescription></DialogHeader>
        {adding && <PeerForm bot={bot} initial={access} onSaved={() => { setAdding(false); refresh() }} onClose={() => setAdding(false)} onAccessLost={onAccessLost} />}
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(removable)} onOpenChange={open => { if (!open) setRemoving(null) }}>
      <DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus() }}>
        <DialogHeader><DialogTitle>Remove bot access?</DialogTitle><DialogDescription>
          {removing?.source_name} will no longer be able to read or message {removing?.target_name}. Work admitted through this grant loses permission to continue.
        </DialogDescription></DialogHeader>
        {write.error && <p role="alert">{write.error}</p>}
        {removing && removable && removing.revision !== removable.revision && <p role="alert">This grant changed. Close the dialog and review it again.</p>}
        <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setRemoving(null)}>Cancel</Button>
          <Button disabled={write.busy || !removable || removable.revision !== removing?.revision} onClick={() => {
            if (removing) void write.run(() => revokeBotPeer({
              path: { bot_id: bot.id, grant_id: removing.id }, body: { revision: removing.revision },
            }), () => { setRemoving(null); refresh() })
          }}>Remove access</Button></div>
      </DialogContent>
    </Dialog>
  </section>
}

function PeerForm({ bot, initial, onSaved, onClose, onAccessLost }: {
  bot: BotSummary; initial: BotPeersView; onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const [query, setQuery] = useState(""), [selected, setSelected] = useState<BotPeerChoice | null>(null)
  const [ack, setAck] = useState(false), [revision] = useState(initial.revision)
  const read = useBotRead(`${bot.id}:peer-choices:${query}`, async signal => (await listBotPeers({
    path: { bot_id: bot.id }, query: { query }, signal,
  })).data, { clearOnError: true })
  const id = useId(), write = useBotWrite(onAccessLost)
  const choices = read.data?.choices || []
  const stale = revision !== initial.revision || (read.data && revision !== read.data.revision)
    || Boolean(selected && read.data && !choices.some(row => row.id === selected.id && row.revision === selected.revision))
  return <form onSubmit={event => {
    event.preventDefault()
    if (selected && ack && read.data && !stale) void write.run(() => addBotPeer({
      path: { bot_id: bot.id }, body: {
        revision, target_bot_id: selected.id, target_revision: selected.revision, acknowledge_audience: ack,
      },
    }), onSaved)
  }}>
    <div className="ns-fields">
      <div className="ns-field"><label htmlFor={`${id}-search`}>Find your bots</label>
        <Input id={`${id}-search`} value={query} maxLength={100} onChange={event => { setQuery(event.target.value); setSelected(null); setAck(false) }} /></div>
      {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
        {choices.length ? <div className="ns-field"><label id={`${id}-target`}>Bot to access</label>
          <Select value={selected?.id || ""} onValueChange={value => { setSelected(choices.find(row => row.id === value) || null); setAck(false) }}>
            <SelectTrigger aria-labelledby={`${id}-target`}><SelectValue placeholder="Choose a bot" /></SelectTrigger>
            <SelectContent>{choices.map(row => <SelectItem value={row.id} key={row.id}>{row.name}</SelectItem>)}</SelectContent>
          </Select>
        </div> : <p>No matching bots are available. Choose a different search or create another bot first.</p>}
        {read.data.choices_truncated && <p>Showing the first 50 matches. Narrow your search to find another bot.</p>}
        {selected && <>
          <p>{bot.name} can read {selected.name}’s existing web conversations and managed sessions, and send it work using its own settings and granted resources. Members of {selected.name} can see those messages.</p>
          <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} />
            <label htmlFor={`${id}-ack`}>I understand that everyone who can use {bot.name}, including people added later, can reach {selected.name} through it. This grants no direct human access or settings changes.</label></div>
        </>}
      </>}
      {stale && <p role="alert">A bot changed while you were reviewing access. Close the dialog and review it again.</p>}
      {write.error && <p role="alert">{write.error}</p>}
    </div>
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={write.busy || !read.data || !selected || !ack || Boolean(stale)}>{write.busy ? "Granting…" : "Grant bot access"}</Button></div>
  </form>
}
