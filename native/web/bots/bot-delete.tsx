import { useId, useState } from "react"
import { Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { deleteBot, type BotDelete, type BotSummary } from "../generated/api"
import { useBotWrite } from "./bot-state"

export function BotDeleteButton({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const [draft, setDraft] = useState<BotDelete>()
  const write = useBotWrite(onAccessLost), id = useId()
  const stale = draft !== undefined && draft.revision !== bot.revision
  if (!bot.can_delete) return null
  return <Dialog open={draft !== undefined} onOpenChange={open => {
    if (!write.busy) setDraft(open ? { revision: bot.revision, request_key: crypto.randomUUID(), confirm_name: "" } : undefined)
  }}>
    <DialogTrigger asChild><Button variant="outline"><Trash2 />Delete bot</Button></DialogTrigger>
    <DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Delete {bot.name}?</DialogTitle><DialogDescription>
        This cannot be undone. Stop its work, remove its chat access, saved memory, tasks, settings and bot-owned keys, and retire its automations.
      </DialogDescription></DialogHeader>
      <p>Connected personal accounts and work already published elsewhere stay in place. Disconnecting the bot here does not uninstall its app from Slack.</p>
      <p className="bot-hint">Billing, audit and execution records follow the workspace’s retention rules.</p>
      <form onSubmit={event => {
        event.preventDefault()
        if (draft && !stale && draft.confirm_name === bot.name) void write.run(
          () => deleteBot({ path: { bot_id: bot.id }, body: draft }),
          () => { setDraft(undefined); onChanged() },
        )
      }}>
        <div className="ns-field"><label htmlFor={id}>Type {bot.name} to confirm</label>
          <Input id={id} autoComplete="off" value={draft?.confirm_name || ""} disabled={write.busy}
            onChange={event => setDraft(current => current && { ...current, confirm_name: event.target.value })} />
        </div>
        {stale && <p role="alert">This bot changed. Cancel and review its current settings before deleting.</p>}
        {write.error && <p role="alert">{write.error}</p>}
        <div className="ns-dialog-actions">
          <Button type="button" variant="outline" disabled={write.busy} onClick={() => setDraft(undefined)}>Cancel</Button>
          <Button variant="destructive" disabled={write.busy || stale || draft?.confirm_name !== bot.name}>
            {write.busy ? "Deleting…" : "Delete permanently"}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}
