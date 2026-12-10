import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  addBotConnection, givePersonalBotConnection, listConnections,
  type BotConnections, type BotPersonalConnectionGrant, type ConnectionView,
} from "../generated/api"
import { useBotRead, useBotWrite, ReadState, ReadNotice } from "./bot-state"
import "../settings/settings.css"
import "./bots.css"

export function BotConnectionForm({ access, userId, personal, onRefresh, onSaved, onClose, onAccessLost, eligible, onGrant, poll = true }: {
  access: BotConnections; userId: string; personal: boolean; onRefresh: () => void; onSaved: () => void; onClose: () => void; onAccessLost: () => void
  eligible?: (connection: ConnectionView) => boolean; onGrant?: (body: BotPersonalConnectionGrant) => Promise<unknown>; poll?: boolean
}) {
  const read = useBotRead(`${userId}:${access.bot_id}:available-connections`, async signal => (await listConnections({ signal })).data, { poll })
  const [selected, setSelected] = useState<ConnectionView | null>(null)
  const [readOnly, setReadOnly] = useState(true), [approval, setApproval] = useState(true), [ack, setAck] = useState(false)
  const [slackAllowed, setSlackAllowed] = useState(false)
  const [revision, setRevision] = useState(access.revision)
  const [conflict, setConflict] = useState<{ access: BotConnections; accounts: ConnectionView[] | undefined } | null>(null)
  const write = useBotWrite(onAccessLost, () => { setConflict({ access, accounts: read.data }); read.refresh(); onRefresh() }), id = useId()
  const choices = read.data?.filter(item => item.enabled && !(item.kind === "gitlab" && item.policy.oauth) && (!personal || item.owner_id === userId && !item.shared && access.personal_connection_kinds.includes(item.kind))
    && (!eligible || eligible(item))
    && !access.items.some(grant => grant.connection_id === item.id && grant.status !== "revoked"))
  const stale = Boolean(conflict) || revision !== access.revision || Boolean(selected && read.data && !choices?.some(item => item.id === selected.id && item.revision === selected.revision))
  return <form onSubmit={event => {
    event.preventDefault()
    if (!selected || stale || !ack || !read.data || read.error) return
    const body = { revision, connection_id: selected.id, connection_revision: selected.revision, acknowledge_access: ack }
    void write.run(() => onGrant ? onGrant(body) : personal
      ? givePersonalBotConnection({ path: { bot_id: access.bot_id }, body })
      : addBotConnection({ path: { bot_id: access.bot_id }, body: {
        ...body, read_only: readOnly, require_approval: approval, slack_allowed: slackAllowed,
      } }), onSaved)
  }}>
    <div className="ns-fields">
      {personal && <p>Custom connections require a bot configurer.</p>}
      <ReadNotice error={read.error} retry={read.refresh} />
      {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : choices?.length
        ? <div className="ns-field"><label id={`${id}-account`}>Connected account</label><Select value={selected?.id || ""} onValueChange={value => {
          setSelected(choices.find(item => item.id === value) || null); setReadOnly(true); setApproval(true); setAck(false); setSlackAllowed(false)
        }}><SelectTrigger aria-labelledby={`${id}-account`}><SelectValue placeholder="Choose an account" /></SelectTrigger>
          <SelectContent>{choices.map(item => <SelectItem key={item.id} value={item.id}>{item.name} · {item.kind}</SelectItem>)}</SelectContent></Select></div>
        : <p>No additional accounts are available. Connect an account in your personal Connections settings first.</p>}
      {selected && read.data && <>
        {personal ? <p>Read only. This grant does not enable direct Slack tool use. Bot members, authorized peers and schedules can use account data. Bot members can see the connection name and who gave access. Shared results may remain in history after withdrawal. Withdraw access from Connections you’ve given on the global Bots page to block future use.</p> : <>
        <div className="bot-permission-option"><Checkbox id={`${id}-read`} checked={readOnly} disabled={selected.read_only} onCheckedChange={value => setReadOnly(value === true)} /><label htmlFor={`${id}-read`}><strong>Read only</strong><span>The bot can read this account without making changes.</span></label></div>
        <div className="bot-permission-option"><Checkbox id={`${id}-approval`} checked={approval} disabled={selected.policy.require_approval !== false} onCheckedChange={value => setApproval(value === true)} /><label htmlFor={`${id}-approval`}><strong>Require approval for writes</strong><span>Existing connection restrictions still apply.</span></label></div>
        <div className="bot-permission-option"><Checkbox id={`${id}-slack`} checked={slackAllowed} onCheckedChange={value => setSlackAllowed(value === true)} /><label htmlFor={`${id}-slack`}><strong>Allow use in Slack</strong><span>People allowed to use this bot can request this account in enabled Slack conversations. Results may be visible to everyone in the channel or DM, including people without Moyai access.</span></label></div>
        </>}
        <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} /><label htmlFor={`${id}-ack`}>{personal
          ? "I understand that people using this bot can ask it to read my account, authorized peers and schedules can use account data, and shared results may remain after I withdraw access."
          : "I understand that people using this bot can ask it to use this connection with the permissions above."}</label></div>
      </>}
      {stale && <p role="alert">Access changed while you were editing. Review the latest connections.{" "}
        <Button type="button" variant="outline" disabled={Boolean(read.error || conflict && (access === conflict.access || read.data === conflict.accounts))}
          onClick={() => { setRevision(access.revision); setSelected(null); setAck(false); setConflict(null) }}>Review latest connections</Button></p>}
      {write.error && <p role="alert">{write.error}</p>}
    </div>
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={write.busy || stale || !selected || !ack || !read.data || Boolean(read.error)}>{write.busy ? "Adding…" : "Grant access"}</Button></div>
  </form>
}
