import { useEffect, useId, useRef, useState } from "react"
import { ArrowLeft, FileText } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  controlBotTemplate, draftBotTemplate, editBotTemplate, getBotTemplate, publishBotTemplateLink, renameBotTemplate,
  type BotSummary, type BotTemplateControl, type BotTemplateEdit, type BotTemplateStart, type BotTemplateView,
} from "../generated/api"
import { appPath } from "../api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import { CreateBotDialog } from "./bot-create"
import { BotTemplateChat } from "./bot-template-chat"

export function DraftBotTemplate({ bot, onAccessLost }: { bot: BotSummary; onAccessLost: () => void }) {
  const [request, setRequest] = useState<BotTemplateStart>()
  const write = useBotWrite(onAccessLost)
  return <div className="bot-template-share">
    <h2>Share as a template</h2>
    <p>Create a reusable version of this bot’s role. Review the full draft before sharing it.</p>
    <Dialog open={request !== undefined} onOpenChange={open => {
      if (!write.busy) setRequest(open ? { revision: bot.revision, request_key: crypto.randomUUID() } : undefined)
    }}>
      <DialogTrigger asChild><Button variant="outline" disabled={bot.state !== "active"}><FileText />Draft template</Button></DialogTrigger>
      <DialogContent className="native-settings-dialog">
        <DialogHeader><DialogTitle>Draft a reusable template?</DialogTitle><DialogDescription>
          This bot must be private to you. Its configured model will use its saved role instructions to draft a name,
          description and reusable prompt. Normal model usage applies. The draft stays private for your review.
          Accounts, secrets, memory and conversations are not copied.
        </DialogDescription></DialogHeader>
        {write.error && <p role="alert">{write.error}</p>}
        {request?.revision !== bot.revision && <p role="status">The bot changed. Close this dialog and review its latest settings.</p>}
        <div className="ns-dialog-actions"><Button variant="outline" disabled={write.busy} onClick={() => setRequest(undefined)}>Cancel</Button>
          <Button disabled={write.busy || request?.revision !== bot.revision} onClick={() => {
            if (request) void write.run(() => draftBotTemplate({ path: { bot_id: bot.id }, body: request }),
              ({ data }) => { location.hash = `bots/templates/library/${data.id}` })
          }}>{write.busy ? "Requesting draft…" : "Create private draft"}</Button></div>
      </DialogContent>
    </Dialog>
  </div>
}

export function SavedBotTemplate({ templateId }: { templateId: string }) {
  const read = useBotRead(templateId, async signal => (await getBotTemplate({ path: { template_id: templateId }, signal })).data,
    { pollMs: 3000 })
  const heading = useRef<HTMLHeadingElement>(null)
  const template = read.data, title = template?.content?.name ?? "Template draft"
  useEffect(() => { document.title = `${title} · Moyai`; heading.current?.focus() }, [title])
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>{title}</h1>
      <p>{template?.content?.description ?? "Your bot is preparing reusable instructions for review."}</p></div>
      <Button variant="outline" asChild><a href="#bots/templates"><ArrowLeft />All templates</a></Button></header>
    {!template ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      <p className="bot-template-attribution">{template.visibility === "private" ? "Private draft" : "Organization template"} · By {template.author_name}</p>
      {template.content ? <>
        <div className="bot-section-heading"><div><h2>Instructions</h2><p>Read the full prompt before using or sharing it.</p></div>
          <div className="bot-actions"><BotTemplateChat template={template.content} />
            <CreateBotDialog initial={template.content}><Button>Use template</Button></CreateBotDialog></div></div>
        <div className="bot-template-prompt" role="region" tabIndex={0} aria-label={`${title} instructions`}>{template.content.instructions}</div>
        <p className="bot-hint">A new bot gets an independent private copy. No accounts, secrets, memory, chats, permissions or automations are transferred.</p>
      </> : <div className="bot-empty" role="status">
        <h2>{template.draft_status === "drafting" ? "Drafting your template…" : "The draft needs attention"}</h2>
        <p>{template.draft_status === "drafting" ? "You can leave this page and return from Templates."
          : "Open the source bot to inspect its task. You can request a new draft from its General settings."}</p>
        {template.source_bot_id && <Button variant="outline" asChild><a href={`#bots/${template.source_bot_id}/chat`}>Open source bot</a></Button>}
      </div>}
      <div className="bot-actions">
        {template.content && (template.can_edit || template.can_rename) && <TemplateEditDialog template={template} onSaved={read.refresh} onAccessLost={read.clear} />}
        {template.can_publish && <TemplatePublication template={template} onChanged={read.refresh} onAccessLost={read.clear} />}
        {template.can_edit && template.visibility === "organization" && <TemplateControl template={template} action="unshare" onChanged={read.refresh} onAccessLost={read.clear} />}
        {template.can_delete && <TemplateControl template={template} action="delete" onChanged={() => { location.hash = "bots/templates" }} onAccessLost={read.clear} />}
      </div>
      {template.publication_blocked && <p className="bot-template-notice" role="status">{template.publication_blocked}</p>}
    </>}
  </section>
}

function TemplateEditDialog({ template, onSaved, onAccessLost }: { template: BotTemplateView; onSaved: () => void; onAccessLost: () => void }) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="outline">{template.can_edit ? "Edit template" : "Rename template"}</Button></DialogTrigger>
    <DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>{template.can_edit ? "Review template" : "Rename template"}</DialogTitle><DialogDescription>
        {template.can_edit ? "Remove private names, credentials and details. If shared with your organization, saved edits update its library entry. Existing bots and public links keep their copies."
          : "Administrators can rename organization templates. Only the author can change their instructions."}
      </DialogDescription></DialogHeader>
      {open && template.content && <TemplateEditForm template={template} initial={{ ...template.content, revision: template.revision }}
        onClose={() => setOpen(false)} onSaved={onSaved} onAccessLost={onAccessLost} />}
    </DialogContent>
  </Dialog>
}

function TemplateEditForm({ template, initial, onClose, onSaved, onAccessLost }: {
  template: BotTemplateView; initial: BotTemplateEdit; onClose: () => void; onSaved: () => void; onAccessLost: () => void
}) {
  const [draft, setDraft] = useState(initial), write = useBotWrite(onAccessLost), id = useId()
  const stale = draft.revision !== template.revision
  return <form onSubmit={event => {
    event.preventDefault()
    void write.run(() => template.can_edit
      ? editBotTemplate({ path: { template_id: template.id }, body: draft })
      : renameBotTemplate({ path: { template_id: template.id }, body: { name: draft.name, revision: draft.revision } }),
    () => { onSaved(); onClose() })
  }}>
    <div className="ns-fields">
      <div className="ns-field"><label htmlFor={`${id}-name`}>Name</label><Input id={`${id}-name`} required autoFocus maxLength={100} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></div>
      {template.can_edit && <>
        <div className="ns-field"><label htmlFor={`${id}-description`}>Description</label><Input id={`${id}-description`} required maxLength={1000} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} /></div>
        <div className="ns-field"><label htmlFor={`${id}-instructions`}>Instructions</label><Textarea id={`${id}-instructions`} required maxLength={32000} value={draft.instructions} onChange={e => setDraft({ ...draft, instructions: e.target.value })} /></div>
      </>}
      {stale && <p role="status">This template changed. Your draft is preserved. <Button type="button" variant="outline" onClick={() => setDraft(initial)}>Load latest version</Button></p>}
      {write.error && <p role="alert">{write.error}</p>}
    </div>
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={stale || write.busy || !draft.name.trim() || !draft.description.trim() || !draft.instructions.trim()}>{write.busy ? "Saving…" : "Save template"}</Button></div>
  </form>
}

function TemplatePublication({ template, onChanged, onAccessLost }: { template: BotTemplateView; onChanged: () => void; onAccessLost: () => void }) {
  const [mode, setMode] = useState<"organization" | "public">(), [revision, setRevision] = useState(0), [ack, setAck] = useState(false)
  const [link, setLink] = useState(""), [copied, setCopied] = useState(false), [copyError, setCopyError] = useState(false)
  const write = useBotWrite(onAccessLost), id = useId()
  function open(value: typeof mode) { setMode(value); setRevision(template.revision); setAck(false); setLink(""); setCopied(false); setCopyError(false) }
  return <>
    {template.visibility === "private" && <Button variant="outline" onClick={() => open("organization")}>Share with organization</Button>}
    <Button variant="outline" onClick={() => open("public")}>Create public link</Button>
    <Dialog open={mode !== undefined} onOpenChange={value => { if (!value && !write.busy) setMode(undefined) }}>
      <DialogContent className="native-settings-dialog">
        <DialogHeader><DialogTitle>{link ? "Public template link" : mode === "public" ? "Create a permanent public link?" : "Share this template?"}</DialogTitle>
          <DialogDescription>{mode === "public" ? "Anyone with this link can read this exact prompt and your display name. The link cannot be edited or revoked. Removing the template or changing it later will not change this snapshot."
            : "Everyone signed in to this organization can read and copy this prompt. Review it for private details first. This does not share access to the source bot."}</DialogDescription></DialogHeader>
        {link ? <div className="ns-fields"><div className="ns-field"><label htmlFor={`${id}-link`}>Permanent public link</label>
          <Textarea id={`${id}-link`} readOnly value={link} onFocus={event => event.currentTarget.select()} /></div>
          <div className="bot-actions"><Button variant="outline" onClick={() => { void navigator.clipboard.writeText(link).then(() => { setCopied(true); setCopyError(false) }, () => setCopyError(true)) }}>{copied ? "Copied" : "Copy link"}</Button>
            <Button variant="outline" asChild><a href={link} target="_blank" rel="noreferrer">Preview public page</a></Button></div>
          {copyError && <p role="alert">Copy is unavailable. Select the link above and copy it manually.</p>}
        </div> : <div className="ns-fields">
          <div className="bot-permission-option"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} />
            <label htmlFor={`${id}-ack`}>I reviewed the complete prompt and confirm it may be read by {mode === "public" ? "anyone with this permanent link" : "my organization"}.</label></div>
          {revision !== template.revision && <p role="alert">The template changed. Close this dialog and review its latest instructions.</p>}
        </div>}
        {write.error && <p role="alert">{write.error}</p>}
        <div className="ns-dialog-actions"><Button variant="outline" disabled={write.busy} onClick={() => setMode(undefined)}>{link ? "Done" : "Cancel"}</Button>
          {!link && <Button disabled={write.busy || !ack || revision !== template.revision} onClick={() => {
            if (mode === "public") void write.run(() => publishBotTemplateLink({
              path: { template_id: template.id }, body: { revision, acknowledge_public: true },
            }), ({ data }) => { setLink(`${location.origin}${appPath("/bot-template")}#${encodeURIComponent(data.token)}`); onChanged() })
            else void write.run(() => controlBotTemplate({
              path: { template_id: template.id }, body: { revision, action: "share", acknowledge_content: true },
            }), () => { setMode(undefined); onChanged() })
          }}>{write.busy ? "Sharing…" : mode === "public" ? "Create public link" : "Share template"}</Button>}
        </div>
      </DialogContent>
    </Dialog>
  </>
}

function TemplateControl({ template, action, onChanged, onAccessLost }: {
  template: BotTemplateView; action: Extract<BotTemplateControl["action"], "unshare" | "delete">; onChanged: () => void; onAccessLost: () => void
}) {
  const [revision, setRevision] = useState<number>(), write = useBotWrite(onAccessLost)
  const label = action === "delete" ? "Delete template" : "Withdraw from organization"
  return <Dialog open={revision !== undefined} onOpenChange={open => { if (!write.busy) setRevision(open ? template.revision : undefined) }}>
    <DialogTrigger asChild><Button variant="outline">{label}</Button></DialogTrigger>
    <DialogContent className="native-settings-dialog"><DialogHeader><DialogTitle>{label}?</DialogTitle><DialogDescription>
      {action === "delete" ? "Remove this template from the library. Previously created bots and permanent public links remain usable."
        : "Return this template to a private draft. Previously created bots and permanent public links remain usable."}
    </DialogDescription></DialogHeader>
      {write.error && <p role="alert">{write.error}</p>}
      {revision !== template.revision && <p role="alert">The template changed. Close this dialog and review its latest version.</p>}
      <div className="ns-dialog-actions"><Button variant="outline" disabled={write.busy} onClick={() => setRevision(undefined)}>Cancel</Button>
        <Button disabled={write.busy || revision !== template.revision} onClick={() => {
          if (revision !== undefined) void write.run(() => controlBotTemplate({ path: { template_id: template.id }, body: { revision, action } }),
            () => { setRevision(undefined); onChanged() })
        }}>{label}</Button></div>
    </DialogContent>
  </Dialog>
}
