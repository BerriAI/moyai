import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { createBotMessage, listBots, type NewMessage } from "../generated/api"
import { ReadState, ReadNotice, useBotRead, useBotWrite } from "./bot-state"
import type { BotCreationDefaults } from "./bot-create"

export function BotTemplateChat({ template }: { template: BotCreationDefaults }) {
  const [open, setOpen] = useState(false), [sending, setSending] = useState(false)
  return <Dialog open={open} onOpenChange={value => { if (!sending) setOpen(value) }}>
    <DialogTrigger asChild><Button variant="outline">Add to an existing bot</Button></DialogTrigger>
    <DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Add {template.name} to a bot</DialogTitle><DialogDescription>
        Review the instructions, then send them as a message in the bot’s current chat. Anyone who can use that bot can read the message.
      </DialogDescription></DialogHeader>
      {open && <TemplateChatForm template={template} onClose={() => setOpen(false)} onSending={setSending} />}
    </DialogContent>
  </Dialog>
}

function TemplateChatForm({ template, onClose, onSending }: {
  template: BotCreationDefaults; onClose: () => void; onSending: (sending: boolean) => void
}) {
  const read = useBotRead("template-chat-bots", async signal => (await listBots({ signal })).data)
  const [botId, setBotId] = useState("")
  const [body, setBody] = useState<Required<Pick<NewMessage, "prompt" | "request_key">>>(
    () => ({ prompt: template.instructions, request_key: crypto.randomUUID() }),
  )
  const [attempted, setAttempted] = useState(false)
  const write = useBotWrite(read.clear), id = useId()
  const choices = read.data?.items.filter(bot => bot.state === "active" && bot.permissions.can_use)
  const selected = choices?.find(bot => bot.id === botId)
  return <form onSubmit={event => {
    event.preventDefault()
    if (!selected || !body.prompt.trim() || write.busy) return
    // Freeze the destination and payload after dispatch. An uncertain response
    // can retry the same native receipt without starting another bot turn.
    setAttempted(true); onSending(true)
    void write.run(() => createBotMessage({ path: { bot_id: selected.id }, body }), ({ data }) => {
      onClose(); location.hash = data.session_id
    }).finally(() => onSending(false))
  }}>
    <div className="ns-fields">
      {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
        <ReadNotice error={read.error} retry={read.refresh} />
        {choices?.length ? <div className="ns-field">
          <label id={`${id}-bot`}>Bot</label>
          <Select value={selected?.id ?? ""} onValueChange={setBotId} disabled={attempted}>
            <SelectTrigger aria-labelledby={`${id}-bot`}><SelectValue placeholder="Choose a bot" /></SelectTrigger>
            <SelectContent>{choices.map(bot => <SelectItem key={bot.id} value={bot.id}>{bot.name} · {bot.shared ? "Shared" : "Private"}</SelectItem>)}</SelectContent>
          </Select>
        </div> : <p>No active bots are available to message. Create a bot or resume one you can use.</p>}
      </>}
      {botId && read.data && !selected && <p role="alert">This bot is no longer available to message.</p>}
      <div className="ns-field"><label htmlFor={`${id}-prompt`}>Instructions to send</label>
        <Textarea id={`${id}-prompt`} required maxLength={32000} value={body.prompt} disabled={attempted}
          onChange={event => setBody({ ...body, prompt: event.target.value })} />
      </div>
      <p className="bot-hint">The bot receives a chat message. Its saved settings and access are unchanged.</p>
    </div>
    {write.error && <div role="alert"><p>{write.error}</p><p>If the connection failed, the message may already be queued. Retry sends the same request. Check the bot’s chat before sending a different message.</p>
      <Button variant="link" asChild><a href={`#bots/${botId}/chat`}>Open bot chat</a></Button></div>}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose} disabled={write.busy}>Cancel</Button>
      <Button disabled={write.busy || !selected || !body.prompt.trim()}>{write.busy ? "Sending…" : attempted ? "Retry send" : "Send to bot"}</Button></div>
  </form>
}
