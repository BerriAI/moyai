import { useEffect, useState } from "react"
import { ArrowLeft, FileText, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  deleteBotMemoryFile, getBotMemoryFile, listBotMemory,
  type BotMemoryDelete, type BotSummary,
} from "../generated/api"
import { ReadState, useBotRead, useBotWrite } from "./bot-state"

export function BotMemoryPage({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const [prefix, setPrefix] = useState(""), [draft, setDraft] = useState("")
  const [selected, setSelected] = useState<{ path: string; scope: string }>()
  const [notice, setNotice] = useState("")
  const read = useBotRead(`${bot.id}:memory:${prefix}`, async signal => (await listBotMemory({
    path: { bot_id: bot.id }, query: { prefix }, signal,
  })).data, { clearOnError: true })
  const listing = read.data
  if (read.data && selected?.scope === read.data.scope_id) return <MemoryFile
    key={`${bot.id}:${selected.scope}:${selected.path}`} botId={bot.id} path={selected.path} scope={selected.scope}
    canDelete={read.data.can_delete && bot.permissions.can_configure} onAccessLost={() => { read.clear(); onAccessLost() }}
    onBack={() => { setSelected(undefined); read.refresh() }}
    onDeleted={() => { setSelected(undefined); setNotice("Saved file deleted."); read.refresh(); onChanged() }}
  />
  return <div>
    {listing && <p>{listing.memory_scope === "bot"
      ? "Saved notes shared across this bot’s web chat, Slack conversations, child sessions and future work. Changing account access keeps these notes."
      : "This older bot keeps separate memories for each audience and account access. These are its current web chat notes."}</p>}
    <p className="bot-hint">Everyone with Can use can read these files. To change a note, ask the bot in chat. Deleting a file does not erase earlier messages or what running sessions have already read.</p>
    <form className="bot-actions" onSubmit={event => { event.preventDefault(); setSelected(undefined); setPrefix(draft); setNotice("") }}>
      <Input aria-label="Filter memory by path prefix" placeholder="Filter by path prefix, e.g. projects/" maxLength={1024}
        value={draft} onChange={event => setDraft(event.target.value)} />
      <Button variant="outline">Filter</Button>
      {prefix && <Button type="button" variant="ghost" onClick={() => { setPrefix(""); setDraft("") }}>Clear filter</Button>}
    </form>
    {notice && <p role="status">{notice}</p>}
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      {read.data.truncated && <p role="status">Showing the first 200 files. Use a more specific path prefix to find another file.</p>}
      {read.data.paths.length ? <ul className="bot-memory-files">{read.data.paths.map(path => <li key={path}>
        <Button variant="ghost" onClick={() => { if (listing) setSelected({ path, scope: listing.scope_id }); setNotice("") }}>
          <FileText aria-hidden="true" /><span>{path}</span>
        </Button>
      </li>)}</ul> : <div className="bot-empty"><FileText aria-hidden="true" /><h2>{prefix ? "No matching files" : "No saved memories yet"}</h2>
        <p>{prefix ? "Try another path prefix or clear the filter." : "Ask the bot to remember a preference or something it should use again."}</p></div>}
    </>}
  </div>
}

function MemoryFile({ botId, path, scope, canDelete, onBack, onDeleted, onAccessLost }: {
  botId: string; path: string; scope: string; canDelete: boolean
  onBack: () => void; onDeleted: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${botId}:${scope}:${path}`, async signal => (await getBotMemoryFile({
    path: { bot_id: botId }, query: { path, scope_id: scope }, signal,
  })).data, { clearOnError: true })
  const [deleting, setDeleting] = useState<BotMemoryDelete>()
  useEffect(() => { if (!canDelete) setDeleting(undefined) }, [canDelete])
  const write = useBotWrite(onAccessLost)
  const file = read.data
  const stale = Boolean(file && deleting && file.version !== deleting.version)
  return <div>
    <Button variant="ghost" onClick={onBack}><ArrowLeft />All memory files</Button>
    {!file ? <ReadState error={read.error} retry={read.refresh} /> : <Dialog
      open={Boolean(deleting) && canDelete} onOpenChange={open => { if (!open && !write.busy) setDeleting(undefined) }}>
      <div className="bot-section-heading bot-memory-heading"><h2>{file.path}</h2>
        {canDelete && <DialogTrigger asChild><Button variant="outline" onClick={() => setDeleting({
          scope_id: file.scope_id, path: file.path, version: file.version, request_key: crypto.randomUUID(),
        })}><Trash2 />Delete file</Button></DialogTrigger>}
      </div>
      {file.truncated && <p role="status">Preview limited to the first 64,000 characters. Deleting removes the entire file.</p>}
      <pre className="bot-memory-content" tabIndex={0} aria-label={`Contents of ${file.path}`}>{file.content || "(Empty file)"}</pre>
        <DialogContent className="native-settings-dialog">
          <DialogHeader><DialogTitle>Delete saved file?</DialogTitle>
            <DialogDescription>This removes the entire saved file. Earlier messages stay in chat, and running sessions can save the information again.</DialogDescription></DialogHeader>
          <p className="bot-memory-path">{deleting?.path}</p>
          {stale && <p role="alert">This file changed while you were reviewing it. Close this dialog and review the latest version.</p>}
          {write.error && <p role="alert">{write.error}</p>}
          <div className="ns-dialog-actions">
            <Button variant="outline" disabled={write.busy} onClick={() => { setDeleting(undefined); read.refresh() }}>Cancel</Button>
            <Button variant="destructive" disabled={write.busy || stale || !deleting} onClick={() => {
              if (deleting) void write.run(() => deleteBotMemoryFile({ path: { bot_id: botId }, body: deleting }), onDeleted)
            }}>{write.busy ? "Deleting…" : "Delete saved file"}</Button>
          </div>
        </DialogContent>
      </Dialog>
    }
  </div>
}
