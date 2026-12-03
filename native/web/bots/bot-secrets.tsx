import { useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  createBotSecret, listBotSecrets, removeBotSecret, replaceBotSecret,
  type BotSecretMetadata, type BotSecretsInventory, type BotSummary,
} from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import { BotSecretChangeRequests } from "./bot-secret-changes"
import { SecretValueField } from "./bot-secret-value"

export function BotSecretsPage({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${bot.id}:secrets`, async signal => (await listBotSecrets({ path: { bot_id: bot.id }, signal })).data)
  const [editor, setEditor] = useState<"new" | BotSecretMetadata | null>(null)
  const [remove, setRemove] = useState<BotSecretMetadata | null>(null)
  const opener = useRef<HTMLButtonElement | null>(null), addButton = useRef<HTMLButtonElement | null>(null)
  const changed = () => { read.refresh(); onChanged() }
  const restoreFocus = (event: Event) => {
    event.preventDefault()
    if (opener.current?.isConnected) opener.current.focus()
    else addButton.current?.focus()
  }
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const inventory = read.data
  return <>
    <ReadNotice error={read.error} retry={read.refresh} />
    <p>Keys saved here belong to this bot. Everyone who can use it, including through Slack, can ask it to use them in its work.</p>
    <p>Values stay hidden after saving. They are supplied only to the command that needs them. Chat restart keeps these keys.</p>
    {!inventory.available ? <p role="status">Bot secrets require Moyai’s product credential broker.</p> : <>
      <BotSecretChangeRequests botId={bot.id} onChanged={changed} />
      <div className="bot-section-heading"><h2>Saved keys</h2><Button ref={addButton} onClick={event => { opener.current = event.currentTarget; setEditor("new") }}>Add secret</Button></div>
      {inventory.items.length ? <div className="bot-member-list">{inventory.items.map(secret => <div className="bot-member-row" key={secret.id}>
        <div><strong><code>{secret.key}</code></strong><p>Value hidden · {secret.status === "active" ? "Available" : secret.status}</p></div>
        <div className="bot-actions"><Button size="sm" variant="outline" onClick={event => { opener.current = event.currentTarget; setEditor(secret) }}>Replace<span className="visually-hidden"> {secret.key}</span></Button>
          <Button size="sm" variant="ghost" onClick={event => { opener.current = event.currentTarget; setRemove(secret) }}>Remove<span className="visually-hidden"> {secret.key}</span></Button></div>
      </div>)}</div> : <div className="bot-empty"><h2>No bot secrets yet</h2><p>Add a key for a service this bot should use.</p></div>}
      <p className="bot-hint">This list contains bot-owned keys. Organization credentials remain available under their existing policies. Personal keys are not copied into this bot.</p>
    </>}
    {editor && <SecretEditor key={editor === "new" ? "new" : editor.id} botId={bot.id} inventory={inventory}
      secret={editor === "new" ? undefined : editor} onClose={() => setEditor(null)}
      onSaved={() => { setEditor(null); changed() }} onAccessLost={onAccessLost} onCloseAutoFocus={restoreFocus} />}
    {remove && <SecretRemoval key={remove.id} botId={bot.id} revision={inventory.revision} secret={remove}
      onClose={() => setRemove(null)} onRemoved={() => { opener.current = addButton.current; setRemove(null); changed() }}
      onAccessLost={onAccessLost} onCloseAutoFocus={restoreFocus} />}
  </>
}

function SecretEditor({ botId, inventory, secret, onClose, onSaved, onAccessLost, onCloseAutoFocus }: {
  botId: string; inventory: BotSecretsInventory; secret?: BotSecretMetadata
  onClose: () => void; onSaved: () => void; onAccessLost: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const id = useId(), write = useBotWrite(onAccessLost)
  const [key, setKey] = useState(secret?.key ?? ""), [value, setValue] = useState("")
  const [reviewed] = useState(() => ({ revision: inventory.revision, requestKey: crypto.randomUUID() }))
  const stale = reviewed.revision !== inventory.revision
  const close = () => { setValue(""); onClose() }
  return <Dialog open onOpenChange={open => { if (!open && !write.busy) close() }}>
    <DialogContent className="native-settings-dialog" onCloseAutoFocus={onCloseAutoFocus} onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}>
      <DialogHeader><DialogTitle>{secret ? `Replace ${secret.key}` : "Add a bot secret"}</DialogTitle>
        <DialogDescription>This key can be used by this bot and its child sessions for anyone allowed to interact with the bot. Its value cannot be revealed after saving.</DialogDescription></DialogHeader>
      <form className="ns-fields" onSubmit={event => {
        event.preventDefault()
        if (stale) return
        const saved = () => { setValue(""); onSaved() }
        if (secret) void write.run(() => replaceBotSecret({ path: { bot_id: botId, identity: secret.id },
          body: { bot_revision: reviewed.revision, revision: secret.revision, value } }), saved)
        else void write.run(() => createBotSecret({ path: { bot_id: botId },
          body: { bot_revision: reviewed.revision, request_key: reviewed.requestKey, key, value } }), saved)
      }}>
        <div className="ns-field"><label htmlFor={`${id}-key`}>Key</label><Input id={`${id}-key`} autoFocus={!secret}
          required pattern="[A-Z][A-Z0-9_]{0,63}" maxLength={64} placeholder="RELEASE_API_KEY" value={key}
          disabled={Boolean(secret) || write.busy} onChange={event => setKey(event.target.value)} />
          <p className="ns-field-hint">The environment variable your command reads. Use uppercase letters, numbers and underscores.</p></div>
        <SecretValueField value={value} onChange={setValue} replacement={Boolean(secret)} disabled={write.busy} autoFocus={Boolean(secret)} />
        {stale && <p role="alert">This bot changed. Close this dialog and review the latest keys before saving.</p>}
        {write.error && <p role="alert">{write.error}</p>}
        <div className="ns-dialog-actions"><Button type="button" variant="outline" disabled={write.busy} onClick={close}>Cancel</Button>
          <Button disabled={write.busy || stale || !value || !key}>{write.busy ? "Saving…" : secret ? "Replace value" : "Save secret"}</Button></div>
      </form>
    </DialogContent>
  </Dialog>
}

function SecretRemoval({ botId, revision, secret, onClose, onRemoved, onAccessLost, onCloseAutoFocus }: {
  botId: string; revision: number; secret: BotSecretMetadata
  onClose: () => void; onRemoved: () => void; onAccessLost: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const [reviewed] = useState(revision), write = useBotWrite(onAccessLost)
  return <Dialog open onOpenChange={open => { if (!open && !write.busy) onClose() }}>
    <DialogContent className="native-settings-dialog" onCloseAutoFocus={onCloseAutoFocus} onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}>
      <DialogHeader><DialogTitle>Remove {secret.key}?</DialogTitle>
        <DialogDescription>New commands cannot use this saved key. Commands already running may finish. This does not revoke the key at its provider.</DialogDescription></DialogHeader>
      {write.error && <p role="alert">{write.error}</p>}
      <div className="ns-dialog-actions"><Button variant="outline" disabled={write.busy} onClick={onClose}>Cancel</Button>
        <Button variant="destructive" disabled={write.busy} onClick={() => void write.run(() => removeBotSecret({
          path: { bot_id: botId, identity: secret.id }, body: { bot_revision: reviewed, revision: secret.revision },
        }), onRemoved)}>{write.busy ? "Removing…" : "Remove secret"}</Button></div>
    </DialogContent>
  </Dialog>
}
