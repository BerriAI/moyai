import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Archive, ArrowLeft, ChevronRight, Code2, Compass, LockKeyhole, MessageSquare, Plus, Search, Settings2, Sparkles, Users, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  addBotConnection, listBotConnections, listConnections, revokeBotConnection,
  controlBot, createBot, getBot, getBotSettings, getBotSharing, listBots, openBotConversation, removeBotMember, setBotMember, updateBotSettings,
  type BotConnectionAccess, type BotConnections, type ConnectionView,
  type BotControl, type BotCreate, type BotEdit, type BotList, type BotMember, type BotPermissionsOutput,
  type BotSettings, type BotSharing, type BotSummary,
} from "../generated/api"
import { ApiError, csrfToken } from "../api"
import { pollVisible } from "../polling"
import "../settings/settings.css"
import "./bots.css"

const message = (error: unknown) => error instanceof Error ? error.message : "The request could not be completed."
const openBot = (id: string, page = "chat") => { location.hash = `bots/${id}/${page}` }
const avatarLabels = { moyai: "Moyai", spark: "Spark", code: "Code", compass: "Compass" } satisfies Record<BotSummary["avatar"], string>

function BotAvatar({ avatar }: { avatar: BotSummary["avatar"] }) {
  const Icon = { moyai: Compass, spark: Sparkles, code: Code2, compass: Compass }[avatar]
  return <span className="bot-avatar" aria-hidden="true">{avatar === "moyai" ? "🗿" : <Icon />}</span>
}

/** Cancel on navigation; confirmed permission loss clears protected content. */
function useBotRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>) {
  const loader = useRef(read)
  loader.current = read
  const [version, setVersion] = useState(0)
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key })
  useEffect(() => pollVisible(async signal => {
    const data = await loader.current(signal)
    if (!signal.aborted) setState({ key, data })
  }, () => 15000, error => setState(previous => ({
    key,
    data: error instanceof ApiError && [401, 403, 404].includes(error.status)
      ? undefined : previous.key === key ? previous.data : undefined,
    error: message(error),
  }))), [key, version])
  return {
    data: state.key === key ? state.data : undefined,
    error: state.key === key ? state.error : undefined,
    refresh: () => setVersion(value => value + 1),
    clear: () => setState({ key, error: "Your access changed. Refresh to check your permissions." }),
  }
}

function useBotWrite(onAccessLost?: () => void) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("")
  const live = useRef(true), pending = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  async function run<T>(write: () => Promise<T>, done: (value: T) => void) {
    if (pending.current) return
    const auth = csrfToken()
    pending.current = true; setBusy(true); setError("")
    try {
      const result = await write()
      if (live.current && csrfToken() === auth) done(result)
    } catch (reason) {
      if (live.current && csrfToken() === auth) {
        setError(message(reason))
        if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) onAccessLost?.()
      }
    } finally {
      pending.current = false
      if (live.current && csrfToken() === auth) setBusy(false)
    }
  }
  return { busy, error, run }
}

function ReadState({ error, retry }: { error?: string; retry: () => void }) {
  return <div className="bot-empty" role={error ? "alert" : "status"}>
    <p>{error || "Loading bots…"}</p>
    {error && <Button variant="outline" onClick={retry}>Try again</Button>}
  </div>
}

function ReadNotice({ error, retry }: { error?: string; retry: () => void }) {
  return error ? <p className="bot-read-notice" role="alert">{error} <Button variant="outline" size="sm" onClick={retry}>Retry</Button></p> : null
}

export function BotsPage({ route, userId, renderConversation }: { route: string; userId: string; renderConversation: (id: string) => ReactNode }) {
  const [, botId, page = "chat"] = route.split("/")
  return botId
    ? <BotPage key={botId} botId={botId} page={page} userId={userId} renderConversation={renderConversation} />
    : <BotInventory userId={userId} />
}

function BotInventory({ userId }: { userId: string }) {
  const [filter, setFilter] = useState("all"), [query, setQuery] = useState(""), [creating, setCreating] = useState(false)
  const read = useBotRead<BotList>(filter === "archived" ? "archived" : "active",
    async signal => (await listBots({ query: { archived: filter === "archived" }, signal })).data)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { document.title = "Bots · Moyai"; heading.current?.focus() }, [])
  const visible = read.data?.items.filter(bot => (filter !== "mine" || bot.owner_id === userId)
    && (filter !== "shared" || bot.shared) && `${bot.name} ${bot.description}`.toLowerCase().includes(query.toLowerCase()))
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Bots</h1><p>Give each bot a purpose, instructions, and its own access.</p></div>
      <Button onClick={() => setCreating(true)}><Plus />Create bot</Button></header>
    <div className="bots-toolbar">
      <label className="bots-search"><Search aria-hidden="true" /><Input type="search" aria-label="Search bots" placeholder="Search bots" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <Select value={filter} onValueChange={setFilter}><SelectTrigger aria-label="Filter bots"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="all">All bots</SelectItem><SelectItem value="mine">Created by me</SelectItem><SelectItem value="shared">Shared</SelectItem><SelectItem value="archived">Archived</SelectItem></SelectContent>
      </Select>
    </div>
    {read.data && <ReadNotice error={read.error} retry={read.refresh} />}
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : visible?.length
      ? <div className="bots-grid">{visible.map(bot => <button className="bot-card" key={bot.id} onClick={() => openBot(bot.id, bot.permissions.can_use ? "chat" : "general")}>
        <div className="bot-card-top"><BotAvatar avatar={bot.avatar} /><span className="bot-state">{bot.state}</span></div>
        <h2>{bot.name}</h2><p>{bot.description || "No description yet."}</p>
        <div className="bot-card-footer">{bot.shared ? <Users size={14} /> : <LockKeyhole size={14} />}<span>{bot.shared ? "Shared" : "Private"}</span><ChevronRight size={16} /></div>
      </button>)}</div>
      : <div className="bot-empty"><BotAvatar avatar="moyai" /><h2>{query || filter !== "all" ? "No matching bots" : "Create your first bot"}</h2>
        <p>{query || filter !== "all" ? "Try another search or clear your filters." : "Start with a private bot. Share access when you’re ready."}</p>
        {(query || filter !== "all") && <Button variant="outline" onClick={() => { setQuery(""); setFilter("all") }}>Clear filters</Button>}</div>}
    <CreateBotDialog open={creating} onClose={() => setCreating(false)} />
  </section>
}

function CreateBotDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return <Dialog open={open} onOpenChange={value => { if (!value) onClose() }}>
    <DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Create a bot</DialogTitle><DialogDescription>Your bot starts private. Give it a clear purpose and share it later.</DialogDescription></DialogHeader>
      {open && <CreateBotForm onClose={onClose} />}
    </DialogContent>
  </Dialog>
}

function CreateBotForm({ onClose }: { onClose: () => void }) {
  const [draft, setDraft] = useState<BotCreate>(() => ({ request_key: crypto.randomUUID(), name: "", description: "", instructions: "", avatar: "moyai" }))
  const write = useBotWrite(), id = useId()
  return <form onSubmit={event => { event.preventDefault(); void write.run(() => createBot({ body: draft }), ({ data }) => { onClose(); openBot(data.bot.id) }) }}>
    <div className="ns-fields">
      <div className="ns-field"><label htmlFor={`${id}-name`}>Name</label><Input id={`${id}-name`} autoFocus required maxLength={100} placeholder="Release helper" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></div>
      <div className="ns-field"><label htmlFor={`${id}-purpose`}>Purpose</label><Input id={`${id}-purpose`} maxLength={1000} placeholder="Keep our releases on track" value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} /></div>
      <div className="ns-field"><label htmlFor={`${id}-instructions`}>Instructions</label><Textarea id={`${id}-instructions`} maxLength={32000} placeholder="What should this bot do, and when should it ask you?" value={draft.instructions} onChange={e => setDraft({ ...draft, instructions: e.target.value })} /></div>
    </div>
    {write.error && <p role="alert">{write.error}</p>}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={write.busy || !draft.name.trim()}>{write.busy ? "Creating…" : "Create bot"}</Button></div>
  </form>
}

function BotChat({ bot, renderConversation }: { bot: BotSummary; renderConversation: (id: string) => ReactNode }) {
  const [sessionId, setSessionId] = useState<string>(), [error, setError] = useState<string>(), [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError(undefined)
    void openBotConversation({ path: { bot_id: bot.id }, signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setSessionId(data.id)
    }, reason => { if (!controller.signal.aborted) setError(message(reason)) })
    return () => controller.abort()
  }, [bot.id, retry])
  if (sessionId) return renderConversation(sessionId)
  return <div className="bot-empty" role={error ? "alert" : "status"}>
    <p>{error || "Opening bot conversation…"}</p>
    {error && <Button variant="outline" onClick={() => setRetry(value => value + 1)}>Try again</Button>}
    <Button variant="ghost" onClick={() => openBot(bot.id, "general")}>Bot settings</Button>
    <Button variant="ghost" onClick={() => { location.hash = "bots" }}>All bots</Button>
  </div>
}

function BotPage({ botId, page, userId, renderConversation }: { botId: string; page: string; userId: string; renderConversation: (id: string) => ReactNode }) {
  const read = useBotRead(botId, async signal => (await getBot({ path: { bot_id: botId }, signal })).data)
  const heading = useRef<HTMLHeadingElement>(null)
  const sharingPage = page === "sharing" || page === "access"
  const title = sharingPage ? "Sharing" : "General"
  useEffect(() => {
    if (page !== "chat") { document.title = `${title} · ${read.data?.name || "Bot"} · Moyai`; heading.current?.focus() }
  }, [botId, page, Boolean(read.data)])
  const bot = read.data
  if (page === "chat") return !bot
    ? <ReadState error={read.error} retry={read.refresh} />
    : bot.permissions.can_use
      ? <BotChat bot={bot} renderConversation={renderConversation} />
      : <div className="bot-empty" role="alert"><p>You do not have permission to use this bot.</p><Button variant="outline" onClick={() => openBot(botId, "general")}>Bot settings</Button></div>
  return <section className="native-settings bot-settings">
    <aside className="ns-rail">
      <Button variant="ghost" className="ns-back" onClick={() => { location.hash = "bots" }}><ArrowLeft />All bots</Button>
      {bot && <><div className="bot-rail-name"><BotAvatar avatar={bot.avatar} /><strong>{bot.name}</strong></div>
        <nav className="ns-navigation open" aria-label="Bot settings">
          {bot.permissions.can_use && <a href={`#bots/${botId}/chat`}><MessageSquare size={17} />Chat</a>}
          <a href={`#bots/${botId}/general`} aria-current={!sharingPage ? "page" : undefined}><Settings2 size={17} />General</a>
          <div className="ns-nav-group"><h2>Access</h2><a href={`#bots/${botId}/${bot.permissions.can_share ? "sharing" : "access"}`} aria-current={sharingPage ? "page" : undefined}><Users size={17} />Sharing</a></div>
        </nav></>}
    </aside>
    <div className="ns-main"><div className="ns-content">
      <header className="bots-heading"><h1 ref={heading} tabIndex={-1}>{title}</h1><Button variant="ghost" size="icon" aria-label="Close bot settings" onClick={() => { location.hash = bot?.permissions.can_use ? `bots/${botId}/chat` : "bots" }}><X /></Button></header>
      {bot && <ReadNotice error={read.error} retry={read.refresh} />}
      {!bot ? <ReadState error={read.error} retry={read.refresh} /> : sharingPage
        ? <><nav className="bot-sharing-tabs" aria-label="Sharing settings">
            {bot.permissions.can_share && <a href={`#bots/${botId}/sharing`} aria-current={page === "sharing" ? "page" : undefined}>Who can use</a>}
            <a href={`#bots/${botId}/access`} aria-current={page === "access" ? "page" : undefined}>What it can access</a>
          </nav>
          {page === "access" ? <BotConnectionsPage key={`${botId}:access`} bot={bot} onChanged={read.refresh} onAccessLost={read.clear} />
            : bot.permissions.can_share
              ? <BotSharingPage key={`${botId}:sharing`} bot={bot} userId={userId} onChanged={read.refresh} onAccessLost={read.clear} />
              : <p role="alert">You do not have permission to manage this bot’s sharing.</p>}</>
        : <BotGeneral key={`${botId}:general`} bot={bot} onChanged={read.refresh} onAccessLost={read.clear} />}
    </div></div>
  </section>
}

function BotConnectionsPage({ bot, onChanged, onAccessLost }: { bot: BotSummary; onChanged: () => void; onAccessLost: () => void }) {
  const read = useBotRead(`${bot.id}:connections`, async signal => (await listBotConnections({ path: { bot_id: bot.id }, signal })).data)
  const [adding, setAdding] = useState(false), [removing, setRemoving] = useState<BotConnectionAccess | null>(null)
  const write = useBotWrite(onAccessLost)
  const refresh = () => { read.refresh(); onChanged() }
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const access = read.data, canAdd = access.can_add && bot.permissions.can_configure
  const current = access.items.filter(item => item.status !== "revoked")
  const removable = removing && access.items.find(item => item.id === removing.id && item.can_revoke)
  return <div>
    <ReadNotice error={read.error} retry={read.refresh} />
    <div className="bot-section-heading"><div><h2>What it can access</h2><p>Connections granted to this bot, and who provided them.</p></div>
      {canAdd && <Button onClick={() => setAdding(true)}><Plus />Add connection</Button>}</div>
    {current.length ? <div className="bot-member-list">{current.map(item => <div className="bot-member-row" key={item.id}>
      <div><strong>{item.name}</strong><p>Given by {item.giver_name} · {item.kind}</p>
        <p>{item.read_only ? "Read only" : "Read and write"} · {item.require_approval ? "Writes require approval" : "Connection approval policy"}
          {item.allowed_tools && ` · ${item.allowed_tools.length} permitted tools`}</p>
        {item.status === "unavailable" && <p role="status">Access changed. Remove this grant and review the connection before adding it again.</p>}</div>
      <span className="bot-state">{item.status === "available" ? "Access granted" : "Needs attention"}</span>
      {item.can_revoke && <Button variant="outline" size="sm" onClick={() => setRemoving(item)}>Remove</Button>}
    </div>)}</div> : <div className="bot-empty"><LockKeyhole /><h3>No connections granted</h3><p>Add an account you can access. The bot keeps that grant when someone else messages it.</p></div>}
    <p className="bot-hint">A grant ends if its giver loses access or the connection changes. People with sharing permission and the original giver can remove it.</p>
    <Dialog open={adding && canAdd} onOpenChange={setAdding}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Add connection</DialogTitle><DialogDescription>Choose one of your connected accounts and review the access you are giving this bot.</DialogDescription></DialogHeader>
      {adding && canAdd && <BotConnectionForm access={access} onSaved={() => { setAdding(false); refresh() }} onClose={() => setAdding(false)} onAccessLost={onAccessLost} />}
    </DialogContent></Dialog>
    <Dialog open={Boolean(removable)} onOpenChange={open => { if (!open) setRemoving(null) }}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Remove connection access?</DialogTitle><DialogDescription>The bot will lose access to {removing?.name}. Adding it again requires a new grant.</DialogDescription></DialogHeader>
      {write.error && <p role="alert">{write.error}</p>}
      <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setRemoving(null)}>Cancel</Button><Button disabled={write.busy} onClick={() => {
        if (removing) void write.run(() => revokeBotConnection({ path: { bot_id: bot.id, grant_id: removing.id }, body: { revision: removing.revision } }), () => { setRemoving(null); refresh() })
      }}>Remove access</Button></div>
    </DialogContent></Dialog>
  </div>
}

function BotConnectionForm({ access, onSaved, onClose, onAccessLost }: {
  access: BotConnections; onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${access.bot_id}:available-connections`, async signal => (await listConnections({ signal })).data)
  const [selected, setSelected] = useState<ConnectionView | null>(null)
  const [readOnly, setReadOnly] = useState(true), [approval, setApproval] = useState(true), [ack, setAck] = useState(false)
  const [revision] = useState(access.revision)
  const write = useBotWrite(onAccessLost), id = useId()
  const choices = read.data?.filter(item => item.enabled && !access.items.some(grant => grant.connection_id === item.id && grant.status !== "revoked"))
  const stale = revision !== access.revision || Boolean(selected && read.data && !choices?.some(item => item.id === selected.id && item.revision === selected.revision))
  return <form onSubmit={event => {
    event.preventDefault()
    if (selected) void write.run(() => addBotConnection({ path: { bot_id: access.bot_id }, body: {
      revision, connection_id: selected.id, connection_revision: selected.revision,
      read_only: readOnly, require_approval: approval, acknowledge_access: ack,
    } }), onSaved)
  }}>
    <div className="ns-fields">
      <ReadNotice error={read.error} retry={read.refresh} />
      {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : choices?.length
        ? <div className="ns-field"><label id={`${id}-account`}>Connected account</label><Select value={selected?.id || ""} onValueChange={value => {
          setSelected(choices.find(item => item.id === value) || null); setReadOnly(true); setApproval(true); setAck(false)
        }}><SelectTrigger aria-labelledby={`${id}-account`}><SelectValue placeholder="Choose an account" /></SelectTrigger>
          <SelectContent>{choices.map(item => <SelectItem key={item.id} value={item.id}>{item.name} · {item.kind}</SelectItem>)}</SelectContent></Select></div>
        : <p>No additional accounts are available. Connect an account in your personal Connections settings first.</p>}
      {selected && read.data && <>
        <div className="bot-permission-option"><Checkbox id={`${id}-read`} checked={readOnly} disabled={selected.read_only} onCheckedChange={value => setReadOnly(value === true)} /><label htmlFor={`${id}-read`}><strong>Read only</strong><span>The bot can read this account without making changes.</span></label></div>
        <div className="bot-permission-option"><Checkbox id={`${id}-approval`} checked={approval} disabled={selected.policy.require_approval !== false} onCheckedChange={value => setApproval(value === true)} /><label htmlFor={`${id}-approval`}><strong>Require approval for writes</strong><span>Existing connection restrictions still apply.</span></label></div>
        <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} /><label htmlFor={`${id}-ack`}>I understand that people using this bot can ask it to use this connection with the permissions above.</label></div>
      </>}
      {stale && <p role="alert">Access changed while you were editing. Close this dialog and review the latest connections.</p>}
      {write.error && <p role="alert">{write.error}</p>}
    </div>
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={write.busy || stale || !selected || !ack || !read.data}>{write.busy ? "Adding…" : "Grant access"}</Button></div>
  </form>
}

function BotGeneral({ bot, onChanged, onAccessLost }: { bot: BotSummary; onChanged: () => void; onAccessLost: () => void }) {
  return <>
    <div className="bot-hero"><BotAvatar avatar={bot.avatar} /><h2>{bot.name}</h2><p>{bot.description}</p></div>
    <div className="bot-overview-row"><Users size={18} /><span>{bot.shared ? "Shared with other people" : "Private to the creator"}</span>
      {bot.permissions.can_share && <Button variant="ghost" onClick={() => openBot(bot.id, "sharing")}>Manage sharing<ChevronRight /></Button>}</div>
    {bot.permissions.can_configure && <BotGeneralEditor bot={bot} onChanged={onChanged} onAccessLost={onAccessLost} />}
  </>
}

function BotGeneralEditor({ bot, onChanged, onAccessLost }: { bot: BotSummary; onChanged: () => void; onAccessLost: () => void }) {
  const read = useBotRead(`${bot.id}:settings`, async signal => (await getBotSettings({ path: { bot_id: bot.id }, signal })).data)
  return read.data
    ? <><ReadNotice error={read.error} retry={read.refresh} /><GeneralForm initial={read.data} onChanged={() => { read.refresh(); onChanged() }} onAccessLost={onAccessLost} /></>
    : <ReadState error={read.error} retry={read.refresh} />
}

function GeneralForm({ initial, onChanged, onAccessLost }: { initial: BotSettings; onChanged: () => void; onAccessLost: () => void }) {
  const toDraft = (value: BotSettings): BotEdit => ({
    revision: value.bot.revision, name: value.bot.name, description: value.bot.description,
    avatar: value.bot.avatar, instructions: value.instructions,
  })
  const [draft, setDraft] = useState(() => toDraft(initial)), [saved, setSaved] = useState(false)
  const [control, setControl] = useState<BotControl["action"] | null>(null)
  const write = useBotWrite(onAccessLost), id = useId()
  const stale = draft.revision !== initial.bot.revision
  return <div className="bot-general-form">
    <form onSubmit={event => { event.preventDefault(); void write.run(() => updateBotSettings({ path: { bot_id: initial.bot.id }, body: draft }), ({ data }) => { setDraft(toDraft(data)); setSaved(true); onChanged() }) }} onChange={() => setSaved(false)}>
      <div className="bot-form-fields">
        <label htmlFor={`${id}-name`}>Name<Input id={`${id}-name`} value={draft.name} required maxLength={100} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <label htmlFor={`${id}-description`}>Purpose<Input id={`${id}-description`} value={draft.description} maxLength={1000} onChange={e => setDraft({ ...draft, description: e.target.value })} /></label>
        <div><label id={`${id}-avatar`}>Avatar</label><div className="bot-avatar-options" role="group" aria-labelledby={`${id}-avatar`}>
          {(["moyai", "spark", "code", "compass"] satisfies BotSummary["avatar"][]).map(avatar => <Button type="button" variant={draft.avatar === avatar ? "secondary" : "outline"} key={avatar} aria-pressed={draft.avatar === avatar} onClick={() => { setDraft({ ...draft, avatar }); setSaved(false) }}><BotAvatar avatar={avatar} />{avatarLabels[avatar]}</Button>)}
        </div></div>
        <label htmlFor={`${id}-instructions`}>Instructions<Textarea id={`${id}-instructions`} value={draft.instructions} maxLength={32000} onChange={e => setDraft({ ...draft, instructions: e.target.value })} /></label>
      </div>
      <p className="bot-hint">Instructions describe the bot’s role. Account and resource permissions are managed separately.</p>
      {stale && <p role="status">This bot has changed. Your draft is preserved. <Button type="button" variant="outline" onClick={() => setDraft(toDraft(initial))}>Load latest settings</Button></p>}
      {write.error && <p role="alert">{write.error}</p>}
      <div className="bot-actions"><Button disabled={write.busy || stale || !draft.name.trim()}>{write.busy ? "Saving…" : "Save changes"}</Button>{saved && <span role="status">Saved</span>}</div>
    </form>
    <div className="bot-details"><span>Created by</span><strong>{initial.creator_name}</strong><span>Status</span><strong>{initial.bot.state}</strong></div>
    <div className="bot-actions">
      {initial.bot.state === "archived" ? initial.bot.can_archive && <Button variant="outline" onClick={() => setControl("unarchive")}>Unarchive</Button> : <>
        <Button variant="outline" onClick={() => setControl(initial.bot.state === "paused" ? "resume" : "pause")}>{initial.bot.state === "paused" ? "Resume" : "Pause"}</Button>
        {initial.bot.can_archive && <Button variant="outline" onClick={() => setControl("archive")}><Archive />Archive bot</Button>}
      </>}
    </div>
    <Dialog open={control !== null} onOpenChange={open => { if (!open) setControl(null) }}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>{control === "archive" ? "Archive this bot?" : control === "unarchive" ? "Unarchive this bot?" : control === "pause" ? "Pause this bot?" : "Resume this bot?"}</DialogTitle>
        <DialogDescription>{control === "archive" ? "Keep the bot’s settings and access records in the archived list. Unarchiving leaves it paused until you resume it." : control === "unarchive" ? "Return this bot to the active list in a paused state." : control === "pause" ? "Keep this bot available in your list while its work is paused." : "Make this bot active again."}</DialogDescription></DialogHeader>
      <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setControl(null)}>Cancel</Button><Button disabled={write.busy} onClick={() => { if (control) void write.run(() => controlBot({ path: { bot_id: initial.bot.id }, body: { revision: initial.bot.revision, action: control } }), () => { setControl(null); onChanged() }) }}>Confirm</Button></div>
      {write.error && <p role="alert">{write.error}</p>}
    </DialogContent></Dialog>
  </div>
}

function BotSharingPage({ bot, userId, onChanged, onAccessLost }: { bot: BotSummary; userId: string; onChanged: () => void; onAccessLost: () => void }) {
  const read = useBotRead(`${bot.id}:sharing`, async signal => (await getBotSharing({ path: { bot_id: bot.id }, signal })).data)
  const [editing, setEditing] = useState<BotMember | "new" | null>(null)
  const [removing, setRemoving] = useState<BotMember | null>(null)
  const write = useBotWrite(onAccessLost)
  const refresh = () => { read.refresh(); onChanged() }
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const sharing = read.data
  return <div>
    <ReadNotice error={read.error} retry={read.refresh} />
    <div className="bot-section-heading"><div><h2>Who can use</h2><p>Control each person’s access independently.</p></div><Button onClick={() => setEditing("new")}><Plus />Add person</Button></div>
    <div className="bot-member-list">{sharing.members.map(member => <div className="bot-member-row" key={member.user_id}>
      <div><strong>{member.name}</strong><p>{member.username}</p></div>
      <div className="bot-permission-labels">{member.creator ? "Creator" : [member.permissions.can_use && "Can use", member.permissions.can_configure && "Can configure", member.permissions.can_share && "Can share"].filter(Boolean).join(" · ")}</div>
      {!member.creator && member.user_id !== userId && <div className="bot-actions"><Button variant="ghost" size="sm" onClick={() => setEditing(member)}>Edit</Button><Button variant="ghost" size="sm" onClick={() => setRemoving(member)}>Remove</Button></div>}
    </div>)}</div>
    <div className="bot-sharing-note"><h2>What sharing includes</h2>{sharing.exposure.map(line => <p key={line}>{line}</p>)}</div>
    <Dialog open={editing !== null} onOpenChange={open => { if (!open) setEditing(null) }}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>{editing === "new" ? "Add person" : "Edit access"}</DialogTitle><DialogDescription>Choose who can use this bot, configure it, or share it with others.</DialogDescription></DialogHeader>
      {editing && <MemberForm key={editing === "new" ? "new" : editing.user_id} sharing={sharing} member={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh() }} onAccessLost={onAccessLost} />}
    </DialogContent></Dialog>
    <Dialog open={removing !== null} onOpenChange={open => { if (!open) setRemoving(null) }}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Remove access?</DialogTitle><DialogDescription>{removing?.name} will lose their permissions for this bot.</DialogDescription></DialogHeader>
      {write.error && <p role="alert">{write.error}</p>}
      <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setRemoving(null)}>Cancel</Button><Button disabled={write.busy} onClick={() => { if (removing) void write.run(() => removeBotMember({ path: { bot_id: bot.id }, body: { revision: sharing.revision, user_id: removing.user_id } }), () => { setRemoving(null); refresh() }) }}>Remove access</Button></div>
    </DialogContent></Dialog>
  </div>
}

function MemberForm({ sharing, member, onClose, onSaved, onAccessLost }: {
  sharing: BotSharing; member?: BotMember; onClose: () => void; onSaved: () => void; onAccessLost: () => void
}) {
  const [username, setUsername] = useState(member?.username || "")
  const [permissions, setPermissions] = useState<BotPermissionsOutput>(member?.permissions || { can_use: true, can_configure: false, can_share: false })
  const [ack, setAck] = useState(false), [revision] = useState(sharing.revision)
  const write = useBotWrite(onAccessLost), id = useId()
  const requiresAck = permissions.can_use && !member?.permissions.can_use
  const options = [
    { key: "can_use", title: "Can use", detail: "Chat, existing history, memory, and managed sessions." },
    { key: "can_configure", title: "Can configure", detail: "Change the bot’s settings." },
    { key: "can_share", title: "Can share", detail: "Manage who has access." },
  ] satisfies { key: keyof BotPermissionsOutput; title: string; detail: string }[]
  return <form onSubmit={event => { event.preventDefault(); void write.run(() => setBotMember({ path: { bot_id: sharing.bot_id }, body: { revision, username, permissions, acknowledge_history: ack } }), onSaved) }}>
    <div className="ns-fields"><div className="ns-field"><label htmlFor={`${id}-username`}>Moyai sign-in name</label><Input id={`${id}-username`} value={username} readOnly={Boolean(member)} required maxLength={200} placeholder="person@example.com" onChange={e => setUsername(e.target.value)} /></div>
      {options.map(option => <div className="bot-permission-option" key={option.key}><Checkbox id={`${id}-${option.key}`} checked={permissions[option.key]} onCheckedChange={checked => setPermissions({ ...permissions, [option.key]: checked === true })} /><label htmlFor={`${id}-${option.key}`}><strong>{option.title}</strong><span>{option.detail}</span></label></div>)}
      {requiresAck && <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} /><label htmlFor={`${id}-ack`}>I understand this person can access existing bot history and ask it to use its granted resources.</label></div>}
    </div>
    {revision !== sharing.revision && <p role="alert">Access changed while you were editing. Close this dialog and review the latest permissions.</p>}
    {write.error && <p role="alert">{write.error}</p>}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={write.busy || revision !== sharing.revision || !username.trim() || !Object.values(permissions).some(Boolean) || (requiresAck && !ack)}>{write.busy ? "Saving…" : "Save access"}</Button></div>
  </form>
}
