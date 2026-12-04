import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Archive, ArrowLeft, ChevronRight, Code2, Compass, Cpu, Gauge, FileText, History, Inbox, CalendarClock, ListTodo, LockKeyhole, MessageSquare, Plus, Search, Settings2, Sparkles, Users, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  addBotConnection, givePersonalBotConnection, listBotConnections, listConnections, listGivenBotConnections, revokeBotConnection,
  controlBot, getBot, getBotSettings, getBotSharing, listBots, openBotConversation, removeBotMember, setBotMember, updateBotSettings,
  type BotConnectionAccess, type BotConnections, type ConnectionView,
  type BotControl, type BotEdit, type BotMember, type BotPermissionsOutput,
  type BotSettings, type BotSharing, type BotSummary,
} from "../generated/api"
import { message, useBotRead, useBotWrite, ReadState, ReadNotice } from "./bot-state"
import { BotPeersPanel } from "./bot-peers"
import { BotPeerRequestsPanel, BotPeerReviewList } from "./bot-peer-requests"
import { BotSlackCallbackNotice, BotSlackPage } from "./bot-slack"
import { BotModelsPage } from "./bot-models"
import { BotUsagePage } from "./bot-usage"
import { BotSecretsPage } from "./bot-secrets"
import { BotMemoryPage } from "./bot-memory"
import { BotHistoryPage } from "./bot-history"
import { BotAutomationsPage } from "./bot-automations"
import { BotWorkPage } from "./bot-work"
import { BotWorkOverview } from "./bot-work-overview"
import { BotTaskBoardPage, BotTaskBoardsPage, BotTaskSharing } from "./bot-tasks"
import { BotDeleteButton } from "./bot-delete"
import { CreateBotDialog } from "./bot-create"
import { BotTemplates } from "./bot-templates"
import { DraftBotTemplate, SavedBotTemplate } from "./bot-template-share"
import { PublicBotTemplate, templateToken } from "./bot-template-public"
import { BotInboxPage } from "./bot-inbox"
import { BotAccessNotification, BotAccessRequestPage, BotAccessRequestsPage, BotAccessReviewList } from "./bot-access-requests"
import slackLogo from "../assets/slack-logo.svg"
import "../settings/settings.css"
import "./bots.css"

const openBot = (id: string, page = "chat") => { location.hash = `bots/${id}/${page}` }
const avatarLabels = { moyai: "Moyai", spark: "Spark", code: "Code", compass: "Compass" } satisfies Record<BotSummary["avatar"], string>

function BotAvatar({ avatar }: { avatar: BotSummary["avatar"] }) {
  const Icon = { moyai: Compass, spark: Sparkles, code: Code2, compass: Compass }[avatar]
  return <span className="bot-avatar" aria-hidden="true">{avatar === "moyai" ? "🗿" : <Icon />}</span>
}

export function BotsPage({ route, userId, renderConversation }: { route: string; userId: string; renderConversation: (id: string) => ReactNode }) {
  if (route.split("?")[0] === "bots/connections") return <GivenBotConnections key={userId} userId={userId} />
  if (route.split("?")[0] === "bots/requests") return <BotAccessRequestsPage userId={userId} />
  if (route.split("?")[0] === "bots/work") return <BotWorkOverview route={route} />
  if (route.split("?")[0] === "bots/tasks") return <BotTaskBoardsPage key={userId} />
  if (route.split("?")[0] === "bots/inbox") return <BotInboxPage route={route} />
  if (route.split("/")[1] === "templates") {
    const [, , kind, id] = route.split("/")
    if (kind === "library" && id) return <SavedBotTemplate key={route} templateId={id} />
    if (kind === "public") return <PublicBotTemplate key={route} token={templateToken(id ?? "")} authenticated />
    return <BotTemplates key={route} templateId={kind} />
  }
  const [, botId, page = "chat"] = route.split("?")[0].split("/")
  if (botId && page === "tasks") return <BotTaskBoardPage key={`${userId}:${botId}`} botId={botId} route={route} />
  return botId
    ? <BotPage key={botId} botId={botId} page={page} route={route} userId={userId} renderConversation={renderConversation} />
    : <BotInventory userId={userId} />
}

function BotInventory({ userId }: { userId: string }) {
  const [filter, setFilter] = useState("all"), [query, setQuery] = useState("")
  const read = useBotRead(`${userId}:${filter === "archived" ? "archived" : "active"}`, async signal =>
    (await listBots({ query: { archived: filter === "archived" }, signal })).data)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { document.title = "Bots · Moyai"; heading.current?.focus() }, [])
  const visible = read.data?.items.filter(bot => (filter !== "mine" || bot.owner_id === userId)
    && (filter !== "shared" || bot.shared) && `${bot.name} ${bot.description}`.toLowerCase().includes(query.toLowerCase()))
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Bots</h1><p>Give each bot a purpose, instructions, and its own access.</p></div>
      <div className="bot-actions"><Button variant="outline" asChild><a href="#bots/templates"><FileText />Templates</a></Button>
        <Button variant="outline" asChild><a href="#bots/work"><ListTodo />All bot work</a></Button>
        <Button variant="outline" asChild><a href="#bots/tasks"><ListTodo />Task boards</a></Button>
        <Button variant="outline" asChild><a href="#bots/inbox"><Inbox />Needs you</a></Button>
        <Button variant="outline" asChild><a href="#bots/connections"><LockKeyhole />Connections you’ve given</a></Button>
        <CreateBotDialog><Button><Plus />Create bot</Button></CreateBotDialog></div></header>
    <BotSlackCallbackNotice />
    <BotAccessNotification />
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
  </section>
}

function GivenBotConnections({ userId }: { userId: string }) {
  const read = useBotRead(`${userId}:given-connections`, async signal => (await listGivenBotConnections({ signal })).data)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { document.title = "Connections you’ve given · Moyai"; heading.current?.focus() }, [])
  return <section className="bots-inventory" aria-label="Connections you’ve given">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Connections you’ve given</h1>
      <p>Review or withdraw your grants, including for bots you can no longer open.</p></div>
      <div className="bot-actions"><Button variant="outline" onClick={read.refresh}>Refresh access</Button>
        <Button variant="outline" asChild><a href="#bots"><ArrowLeft />All bots</a></Button></div></header>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      <BotConnectionList items={read.data} showBots refresh={read.refresh} onAccessLost={read.clear} />
    </>}
  </section>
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
  }, [bot.id, bot.revision, retry])
  if (sessionId) return renderConversation(sessionId)
  return <div className="bot-empty" role={error ? "alert" : "status"}>
    <p>{error || "Opening bot conversation…"}</p>
    {error && <Button variant="outline" onClick={() => setRetry(value => value + 1)}>Try again</Button>}
    <Button variant="ghost" onClick={() => openBot(bot.id, "general")}>Bot settings</Button>
    <Button variant="ghost" onClick={() => { location.hash = "bots" }}>All bots</Button>
  </div>
}

function BotPage({ botId, page, route, userId, renderConversation }: { botId: string; page: string; route: string; userId: string; renderConversation: (id: string) => ReactNode }) {
  const read = useBotRead(botId, async signal => (await getBot({ path: { bot_id: botId }, signal })).data)
  const heading = useRef<HTMLHeadingElement>(null)
  const sharingPage = page === "sharing" || page === "access"
  const title = page === "inbox" ? "Needs you" : page === "secrets" ? "Secrets" : page === "usage" ? "Usage & limits" : page === "automations" ? "Automations" : page === "work" ? "Work" : page === "history" ? "Chat history" : page === "memory" ? "Memory" : page === "models" ? "Agent models" : page === "slack" ? "Slack" : sharingPage ? "Sharing" : "General"
  useEffect(() => {
    if (page !== "chat") { document.title = `${title} · ${read.data?.name || "Bot"} · Moyai`; heading.current?.focus() }
  }, [botId, page, Boolean(read.data)])
  const bot = read.data
  if (!bot && (read.status === 403 || read.status === 404)) return <BotAccessRequestPage botId={botId} onGranted={read.refresh} />
  if (bot?.state === "deleting" || bot?.state === "deleted") return <section className="bot-empty" role="status">
    <h1>{bot.state === "deleted" ? "Bot deleted" : "Deleting bot…"}</h1>
    <p>{bot.state === "deleted" ? "This bot can no longer be opened or restored." : "Access is removed. Waiting for active work to stop and saved data to be cleared."}</p>
    <Button variant="outline" onClick={read.refresh}>Refresh status</Button>
    <Button variant="ghost" onClick={() => { location.hash = "bots" }}>All bots</Button>
  </section>
  if (page === "chat") return !bot
    ? <ReadState error={read.error} retry={read.refresh} />
    : bot.permissions.can_use
      ? <BotChat bot={bot} renderConversation={renderConversation} />
      : <BotAccessRequestPage botId={botId} onGranted={read.refresh} settings />
  return <section className="native-settings bot-settings">
    <aside className="ns-rail">
      <Button variant="ghost" className="ns-back" onClick={() => { location.hash = "bots" }}><ArrowLeft />All bots</Button>
      {bot && <><div className="bot-rail-name"><BotAvatar avatar={bot.avatar} /><strong>{bot.name}</strong></div>
        <nav className="ns-navigation open" aria-label="Bot settings">
          {bot.permissions.can_use && <a href={`#bots/${botId}/chat`}><MessageSquare size={17} />Chat</a>}
          {bot.permissions.can_use && <a href={`#bots/${botId}/work`} aria-current={page === "work" ? "page" : undefined}><ListTodo size={17} />Work</a>}
          {bot.permissions.can_use && <a href={`#bots/${botId}/tasks`}><ListTodo size={17} />Tasks</a>}
          {bot.permissions.can_use && <a href={`#bots/${botId}/inbox`} aria-current={page === "inbox" ? "page" : undefined}><Inbox size={17} />Needs you</a>}
          <a href={`#bots/${botId}/general`} aria-current={!sharingPage && !["slack", "models", "memory", "history", "work", "automations", "usage", "secrets", "inbox"].includes(page) ? "page" : undefined}><Settings2 size={17} />General</a>
          {bot.permissions.can_configure && <a href={`#bots/${botId}/automations`} aria-current={page === "automations" ? "page" : undefined}><CalendarClock size={17} />Automations</a>}
          {bot.can_manage_usage && <a href={`#bots/${botId}/usage`} aria-current={page === "usage" ? "page" : undefined}><Gauge size={17} />Usage &amp; limits</a>}
          {bot.permissions.can_configure && <a href={`#bots/${botId}/secrets`} aria-current={page === "secrets" ? "page" : undefined}><LockKeyhole size={17} />Secrets</a>}
          {bot.permissions.can_configure && <a href={`#bots/${botId}/models`} aria-current={page === "models" ? "page" : undefined}><Cpu size={17} />Agent models</a>}
          {bot.permissions.can_use && <a href={`#bots/${botId}/memory`} aria-current={page === "memory" ? "page" : undefined}><FileText size={17} />Memory</a>}
          {bot.permissions.can_use && <a href={`#bots/${botId}/history`} aria-current={page === "history" ? "page" : undefined}><History size={17} />Chat history</a>}
          <div className="ns-nav-group"><h2>Access</h2><a href={`#bots/${botId}/${bot.permissions.can_share ? "sharing" : "access"}`} aria-current={sharingPage ? "page" : undefined}><Users size={17} />Sharing</a>
            {bot.permissions.can_configure && <a href={`#bots/${botId}/slack`} aria-current={page === "slack" ? "page" : undefined}><img src={slackLogo} alt="" width={17} height={17} />Slack</a>}</div>
        </nav></>}
    </aside>
    <div className="ns-main"><div className="ns-content">
      <header className="bots-heading"><h1 ref={heading} tabIndex={-1}>{title}</h1><Button variant="ghost" size="icon" aria-label="Close bot settings" onClick={() => { location.hash = bot?.permissions.can_use ? `bots/${botId}/chat` : "bots" }}><X /></Button></header>
      {bot && <ReadNotice error={read.error} retry={read.refresh} />}
      {!bot ? <ReadState error={read.error} retry={read.refresh} /> : page === "usage"
        ? bot.can_manage_usage
          ? <BotUsagePage key={`${botId}:usage`} bot={bot} onChanged={read.refresh} onAccessLost={read.clear} />
          : <p role="alert">Only this bot’s creator and administrators can view usage or manage limits.</p>
        : page === "secrets"
        ? bot.permissions.can_configure
          ? <BotSecretsPage key={`${botId}:secrets`} bot={bot} onChanged={read.refresh} onAccessLost={read.clear} />
          : <p role="alert">You do not have permission to configure this bot’s secrets.</p>
        : page === "automations"
        ? bot.permissions.can_configure
          ? <BotAutomationsPage key={`${botId}:automations`} bot={bot} />
          : <p role="alert">You do not have permission to configure this bot’s automations.</p>
        : page === "inbox"
        ? bot.permissions.can_use
          ? <BotInboxPage key={`${botId}:inbox`} route={route} botId={botId} />
          : <p role="alert">You do not have permission to read this bot’s inbox.</p>
        : page === "work"
        ? bot.permissions.can_use
          ? <BotWorkPage key={`${botId}:work`} bot={bot} />
          : <p role="alert">You do not have permission to read this bot’s work.</p>
        : page === "history"
        ? bot.permissions.can_use
          ? <BotHistoryPage key={`${botId}:history`} bot={bot} />
          : <p role="alert">You do not have permission to read this bot’s chat history.</p>
        : page === "memory"
        ? bot.permissions.can_use
          ? <BotMemoryPage key={`${botId}:memory`} bot={bot} onChanged={read.refresh} onAccessLost={read.clear} />
          : <p role="alert">You do not have permission to read this bot’s memory.</p>
        : page === "models"
        ? bot.permissions.can_configure
          ? <BotModelsPage key={`${botId}:models`} bot={bot} onChanged={read.refresh} onAccessLost={read.clear} />
          : <p role="alert">You do not have permission to configure this bot’s models.</p>
        : page === "slack"
        ? bot.permissions.can_configure
          ? <BotSlackPage key={`${botId}:slack`} bot={bot} onChanged={read.refresh} onAccessLost={read.clear} />
          : <p role="alert">You do not have permission to configure this bot’s Slack app.</p>
        : sharingPage
        ? <><nav className="bot-sharing-tabs" aria-label="Sharing settings">
            {bot.permissions.can_share && <a href={`#bots/${botId}/sharing`} aria-current={page === "sharing" ? "page" : undefined}>Who can use</a>}
            <a href={`#bots/${botId}/access`} aria-current={page === "access" ? "page" : undefined}>What it can access</a>
          </nav>
          {page === "access" ? <BotConnectionsPage key={`${botId}:access`} bot={bot} userId={userId} onChanged={read.refresh} onAccessLost={read.clear} />
            : bot.permissions.can_share
              ? <BotSharingPage key={`${botId}:sharing`} bot={bot} userId={userId} onChanged={read.refresh} onAccessLost={read.clear} />
              : <p role="alert">You do not have permission to manage this bot’s sharing.</p>}</>
        : <BotGeneral key={`${botId}:general`} bot={bot} userId={userId} onChanged={read.refresh} onAccessLost={read.clear} />}
    </div></div>
  </section>
}

function BotConnectionsPage({ bot, userId, onChanged, onAccessLost }: { bot: BotSummary; userId: string; onChanged: () => void; onAccessLost: () => void }) {
  const read = useBotRead(`${bot.id}:connections`, async signal => (await listBotConnections({ path: { bot_id: bot.id }, signal })).data)
  const [adding, setAdding] = useState<"manage" | "personal" | null>(null)
  const refresh = () => { read.refresh(); onChanged() }
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const access = read.data, canAdd = access.can_add && bot.permissions.can_configure
  const canGive = access.can_give_personal && bot.permissions.can_use
  const canGrant = adding === "personal" ? canGive : canAdd
  const title = adding === "personal" ? "Give personal read access" : "Add connection"
  return <div>
    <ReadNotice error={read.error} retry={read.refresh} />
    <div className="bot-section-heading"><div><h2>What it can access</h2><p>Connections granted to this bot, and who provided them.</p></div>
      {canAdd ? <Button onClick={() => setAdding("manage")}><Plus />Add connection</Button>
        : canGive && <Button onClick={() => setAdding("personal")}><Plus />Give personal read access</Button>}</div>
    <BotConnectionList items={access.items} refresh={refresh} onAccessLost={onAccessLost} />
    <BotPeersPanel bot={bot} onChanged={refresh} onAccessLost={onAccessLost} />
    {bot.permissions.can_configure && <BotPeerRequestsPanel bot={bot} onChanged={refresh} onAccessLost={onAccessLost} />}
    <Dialog open={Boolean(adding && canGrant)} onOpenChange={open => { if (!open) setAdding(null) }}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{adding === "personal"
        ? "Choose one private account you own and review the read access you are giving this bot."
        : "Choose one of your connected accounts and review the access you are giving this bot."}</DialogDescription></DialogHeader>
      {adding && canGrant && <BotConnectionForm access={access} userId={userId} personal={adding === "personal"} onRefresh={refresh}
        onSaved={() => { setAdding(null); refresh() }} onClose={() => setAdding(null)} onAccessLost={onAccessLost} />}
    </DialogContent></Dialog>
  </div>
}

function BotConnectionList({ items, showBots = false, refresh, onAccessLost }: {
  items: BotConnectionAccess[]; showBots?: boolean; refresh: () => void; onAccessLost: () => void
}) {
  const [removing, setRemoving] = useState<BotConnectionAccess | null>(null)
  const [conflict, setConflict] = useState<BotConnectionAccess[] | null>(null)
  const write = useBotWrite(onAccessLost, () => { setConflict(items); refresh() })
  const current = items.filter(item => item.status !== "revoked")
  const removable = removing && current.find(item => item.id === removing.id && item.can_revoke)
  const stale = Boolean(conflict || removable && removable.revision !== removing?.revision)
  return <>
    {current.length ? <div className="bot-member-list">{current.map(item => <div className="bot-member-row" key={item.id}>
      <div><strong>{item.name}</strong><p>Given by {item.giver_name} · {item.kind}</p>
        {showBots && <p>Bot: {item.bot_name == null ? item.bot_id : <a href={`#bots/${item.bot_id}/access`}>{item.bot_name}</a>}</p>}
        <p>{item.read_only ? "Read only" : "Read and write"} · {item.require_approval ? "Writes require approval" : "Connection approval policy"}
          {item.allowed_tools && ` · ${item.allowed_tools.length} permitted tools`}</p>
        <p>{item.slack_allowed ? "Available in web chat and enabled Slack conversations" : "Direct Slack tool use is not granted"}</p>
        {item.status === "unavailable" && <p role="status">Access changed. Remove this grant and review the connection before adding it again.</p>}</div>
      <span className="bot-state">{item.status === "available" ? "Access granted" : "Needs attention"}</span>
      {item.can_revoke && <Button variant="outline" size="sm" onClick={() => { setRemoving(item); setConflict(null) }}>Remove</Button>}
    </div>)}</div> : <p className="bot-hint">{showBots ? "You have no current connection grants." : "No connections granted."}</p>}
    <p className="bot-hint">Withdrawal blocks future use. Results already shared may remain in conversation history. The original giver and people with sharing permission can remove access.</p>
    <Dialog open={Boolean(removable)} onOpenChange={open => { if (!open) setRemoving(null) }}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Remove connection access?</DialogTitle><DialogDescription>The bot will lose access to {removing?.name}. Withdrawal blocks future use; results already shared may remain in conversation history. Adding it again requires a new grant.</DialogDescription></DialogHeader>
      {stale && <p role="alert">This grant changed. Review the current access before removing it.{" "}
        <Button variant="outline" disabled={conflict === items} onClick={() => { setRemoving(removable || null); setConflict(null) }}>Review latest access</Button></p>}
      {write.error && <p role="alert">{write.error}</p>}
      <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setRemoving(null)}>Cancel</Button><Button disabled={write.busy || stale} onClick={() => {
        if (removing && !stale) void write.run(() => revokeBotConnection({ path: { bot_id: removing.bot_id, grant_id: removing.id }, body: { revision: removing.revision } }), () => { setRemoving(null); refresh() })
      }}>Remove access</Button></div>
    </DialogContent></Dialog>
  </>
}

function BotConnectionForm({ access, userId, personal, onRefresh, onSaved, onClose, onAccessLost }: {
  access: BotConnections; userId: string; personal: boolean; onRefresh: () => void; onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${userId}:${access.bot_id}:available-connections`, async signal => (await listConnections({ signal })).data)
  const [selected, setSelected] = useState<ConnectionView | null>(null)
  const [readOnly, setReadOnly] = useState(true), [approval, setApproval] = useState(true), [ack, setAck] = useState(false)
  const [slackAllowed, setSlackAllowed] = useState(false)
  const [revision, setRevision] = useState(access.revision)
  const [conflict, setConflict] = useState<{ access: BotConnections; accounts: ConnectionView[] | undefined } | null>(null)
  const write = useBotWrite(onAccessLost, () => { setConflict({ access, accounts: read.data }); read.refresh(); onRefresh() }), id = useId()
  const choices = read.data?.filter(item => item.enabled && (!personal || item.owner_id === userId && !item.shared && access.personal_connection_kinds.includes(item.kind))
    && !access.items.some(grant => grant.connection_id === item.id && grant.status !== "revoked"))
  const stale = Boolean(conflict) || revision !== access.revision || Boolean(selected && read.data && !choices?.some(item => item.id === selected.id && item.revision === selected.revision))
  return <form onSubmit={event => {
    event.preventDefault()
    if (!selected || stale || !ack || !read.data || read.error) return
    const body = { revision, connection_id: selected.id, connection_revision: selected.revision, acknowledge_access: ack }
    void write.run(() => personal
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

function BotGeneral({ bot, userId, onChanged, onAccessLost }: { bot: BotSummary; userId: string; onChanged: () => void; onAccessLost: () => void }) {
  return <>
    <div className="bot-hero"><BotAvatar avatar={bot.avatar} /><h2>{bot.name}</h2><p>{bot.description}</p></div>
    <div className="bot-overview-row"><Users size={18} /><span>{bot.shared ? "Shared with other people" : "Private to the creator"}</span>
      {bot.permissions.can_share && <Button variant="ghost" onClick={() => openBot(bot.id, "sharing")}>Manage sharing<ChevronRight /></Button>}</div>
    {bot.permissions.can_configure && <BotGeneralEditor bot={bot} onChanged={onChanged} onAccessLost={onAccessLost} />}
    {bot.owner_id === userId && <DraftBotTemplate bot={bot} onAccessLost={onAccessLost} />}
    <BotDeleteButton bot={bot} onChanged={onChanged} onAccessLost={onAccessLost} />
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
      {(initial.bot.state === "archived" ? initial.bot.can_archive ? ["unarchive"] as const : []
        : [initial.bot.state === "paused" ? "resume" : "pause", ...(initial.bot.state === "active" ? ["restart"] as const : []),
          ...(initial.bot.can_archive ? ["archive"] as const : [])] satisfies BotControl["action"][]).map(action =>
        <BotControlButton key={action} bot={initial.bot} action={action} onChanged={onChanged} onAccessLost={onAccessLost} />)}
    </div>
  </div>
}

const botControls = {
  restart: { label: "Restart chat", title: "Restart this bot’s chat?", description: "Stop active and queued work in the current web chat and start a fresh chat when it opens. Saved memory, instructions and granted accounts stay available. Earlier chats remain in Chat history. Child sessions and Slack threads continue independently." },
  pause: { label: "Pause", title: "Pause this bot?", description: "Keep this bot available in your list while its work is paused." },
  resume: { label: "Resume", title: "Resume this bot?", description: "Make this bot active again." },
  archive: { label: "Archive bot", title: "Archive this bot?", description: "Keep the bot’s settings in the archived list and remove access to and from other bots. Unarchiving leaves it paused and does not restore those bot grants." },
  unarchive: { label: "Unarchive", title: "Unarchive this bot?", description: "Return this bot to the active list in a paused state." },
} satisfies Record<BotControl["action"], { label: string; title: string; description: string }>

function BotControlButton({ bot, action, onChanged, onAccessLost }: {
  bot: BotSummary; action: BotControl["action"]; onChanged: () => void; onAccessLost: () => void
}) {
  const [revision, setRevision] = useState<number>()
  const write = useBotWrite(onAccessLost), copy = botControls[action]
  return <Dialog open={revision !== undefined} onOpenChange={open => setRevision(open ? bot.revision : undefined)}>
    <DialogTrigger asChild><Button variant="outline">{action === "archive" && <Archive />}{copy.label}</Button></DialogTrigger>
    <DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>{copy.title}</DialogTitle><DialogDescription>{copy.description}</DialogDescription></DialogHeader>
      <div className="ns-dialog-actions">
        <Button variant="outline" onClick={() => setRevision(undefined)}>Cancel</Button>
        <Button disabled={write.busy} onClick={() => {
          if (revision !== undefined) void write.run(() => controlBot({ path: { bot_id: bot.id }, body: { revision, action } }),
            () => { setRevision(undefined); onChanged() })
        }}>Confirm</Button>
      </div>
      {write.error && <p role="alert">{write.error}</p>}
    </DialogContent>
  </Dialog>
}

function BotSharingPage({ bot, userId, onChanged, onAccessLost }: { bot: BotSummary; userId: string; onChanged: () => void; onAccessLost: () => void }) {
  const read = useBotRead(`${bot.id}:sharing`, async signal => (await getBotSharing({ path: { bot_id: bot.id }, signal })).data)
  const [editing, setEditing] = useState<BotMember | "new" | null>(null)
  const [removing, setRemoving] = useState<BotMember | null>(null)
  const editingTrigger = useRef<HTMLButtonElement | null>(null)
  const write = useBotWrite(onAccessLost)
  const refresh = () => { read.refresh(); onChanged() }
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const sharing = read.data
  return <div>
    <ReadNotice error={read.error} retry={read.refresh} />
    <div className="bot-section-heading"><div><h2>Who can use</h2><p>Control each person’s access independently.</p></div><Button onClick={event => { editingTrigger.current = event.currentTarget; setEditing("new") }}><Plus />Add person</Button></div>
    <div className="bot-member-list">{sharing.members.map(member => <div className="bot-member-row" key={member.user_id}>
      <div><strong>{member.name}</strong><p>{member.username || "Account unavailable"}</p></div>
      <div className="bot-permission-labels">{member.creator ? "Creator" : [member.permissions.can_use && "Can use", member.permissions.can_configure && "Can configure", member.permissions.can_share && "Can share"].filter(Boolean).join(" · ")}</div>
      {!member.creator && member.user_id !== userId && <div className="bot-actions"><Button variant="ghost" size="sm" onClick={event => { editingTrigger.current = event.currentTarget; setEditing(member) }}>Edit</Button><Button variant="ghost" size="sm" onClick={() => setRemoving(member)}>Remove</Button></div>}
    </div>)}</div>
    <div className="bot-sharing-note"><h2>What sharing includes</h2>{sharing.exposure.map(line => <p key={line}>{line}</p>)}</div>
    <BotTaskSharing botId={bot.id} changed={refresh} accessLost={onAccessLost} />
    <BotAccessReviewList botId={bot.id} userId={userId} onChanged={refresh} onAccessLost={onAccessLost} />
    <BotPeerReviewList botId={bot.id} userId={userId} onChanged={refresh} onAccessLost={onAccessLost} />
    <BotPeersPanel bot={bot} incoming onChanged={refresh} onAccessLost={onAccessLost} />
    <Dialog open={editing !== null} onOpenChange={open => { if (!open) setEditing(null) }}><DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); if (editingTrigger.current?.isConnected) editingTrigger.current.focus() }}>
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
  const identifierLabel = sharing.member_lookup === "email" ? "Sign-in email" : "Moyai sign-in name"
  const options = [
    { key: "can_use", title: "Can use", detail: "Chat, existing history, memory, and managed sessions." },
    { key: "can_configure", title: "Can configure", detail: "Change the bot’s settings." },
    { key: "can_share", title: "Can share", detail: "Manage who has access." },
  ] satisfies { key: keyof BotPermissionsOutput; title: string; detail: string }[]
  return <form onSubmit={event => { event.preventDefault(); void write.run(() => setBotMember({ path: { bot_id: sharing.bot_id }, body: { revision, ...(member ? { user_id: member.user_id } : { username }), permissions, acknowledge_history: ack } }), onSaved) }}>
    <div className="ns-fields"><div className="ns-field"><label htmlFor={`${id}-username`}>{identifierLabel}</label><Input id={`${id}-username`} value={username} readOnly={Boolean(member)} required={!member} maxLength={254} placeholder={sharing.member_lookup === "email" ? "person@example.com" : "Exact sign-in name"} aria-describedby={`${id}-identifier-help`} onChange={e => setUsername(e.target.value)} />
      <p id={`${id}-identifier-help`}>{member ? "Changes apply to this existing member." : sharing.member_lookup === "email" ? "Use the email of someone who has already signed in to Moyai." : "Use an existing individual Moyai account."}</p></div>
      {options.map(option => <div className="bot-permission-option" key={option.key}><Checkbox id={`${id}-${option.key}`} checked={permissions[option.key]} onCheckedChange={checked => setPermissions({ ...permissions, [option.key]: checked === true })} /><label htmlFor={`${id}-${option.key}`}><strong>{option.title}</strong><span>{option.detail}</span></label></div>)}
      {requiresAck && <div className="bot-permission-option bot-sharing-ack"><Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={value => setAck(value === true)} /><label htmlFor={`${id}-ack`}>I understand this person can access existing bot history and ask it to use its granted resources, including other bots. Existing bot grants stay available to this larger audience.</label></div>}
    </div>
    {revision !== sharing.revision && <p role="alert">Access changed while you were editing. Close this dialog and review the latest permissions.</p>}
    {write.error && <p role="alert">{write.error}</p>}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={write.busy || revision !== sharing.revision || (!member && !username.trim()) || !Object.values(permissions).some(Boolean) || (requiresAck && !ack)}>{write.busy ? "Saving…" : "Save access"}</Button></div>
  </form>
}
