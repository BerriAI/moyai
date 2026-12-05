import { useId, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { createBot, copyPublicBotTemplate, type BotCreate } from "../generated/api"
import { useBotWrite } from "./bot-state"

export type BotCreationDefaults = Required<Pick<BotCreate, "name" | "description" | "instructions" | "avatar">>

export function CreateBotDialog({ children, initial, publicToken }: {
  children: ReactNode; initial?: BotCreationDefaults; publicToken?: string
}) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>{children}</DialogTrigger>
    <DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Create a bot</DialogTitle><DialogDescription>
        {initial ? "Review and edit your copy of these instructions. Your bot starts private, with no accounts, secrets or saved memory."
          : "Your bot starts private. Give it a clear purpose and share it later."}
      </DialogDescription></DialogHeader>
      {open && <CreateBotForm onClose={() => setOpen(false)} initial={initial} publicToken={publicToken} />}
    </DialogContent>
  </Dialog>
}

function CreateBotForm({ onClose, initial, publicToken }: { onClose: () => void; initial?: BotCreationDefaults; publicToken?: string }) {
  const [draft, setDraft] = useState<BotCreate>(() => ({
    request_key: crypto.randomUUID(), name: initial?.name ?? "", description: initial?.description ?? "",
    instructions: initial?.instructions ?? "", avatar: initial?.avatar ?? "moyai",
  }))
  const write = useBotWrite(), id = useId()
  return <form onSubmit={event => {
    event.preventDefault()
    void write.run(() => publicToken ? copyPublicBotTemplate({ body: { ...draft, token: publicToken } }) : createBot({ body: draft }),
      ({ data }) => { onClose(); location.hash = `bots/${data.bot.id}/chat` })
  }}>
    <div className="ns-fields">
      <div className="ns-field"><label htmlFor={`${id}-name`}>Name</label><Input id={`${id}-name`} autoFocus required maxLength={100} placeholder="Release helper" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></div>
      <div className="ns-field"><label htmlFor={`${id}-purpose`}>Purpose</label><Input id={`${id}-purpose`} maxLength={1000} placeholder="Keep our releases on track" value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} /></div>
      <div className="ns-field"><label htmlFor={`${id}-instructions`}>Instructions</label><Textarea id={`${id}-instructions`} maxLength={32000} placeholder="What should this bot do, and when should it ask you?" value={draft.instructions} onChange={e => setDraft({ ...draft, instructions: e.target.value })} /></div>
    </div>
    {write.error && <p role="alert">{write.error}</p>}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={write.busy || !draft.name.trim()}>{write.busy ? "Creating…" : "Create bot"}</Button></div>
  </form>
}
