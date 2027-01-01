import React from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowUpRight, ChevronRight, LoaderCircle, Plus, Search } from "lucide-react"
import type { Bot, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { usePhone } from "../phone"
import { useSidebarScroll } from "../sidebarScrollState"
import { api } from "../v2-api"
import { BotAvatar } from "./BotAvatar"
import { BotRow } from "./BotMenu"
import { botExamples, type BotExample } from "./botExamples"
import { botState } from "./botWorkState"
import { NewBot } from "./NewBot"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import { botChat } from "./SessionHistory"
import "./bots.css"

const lastBotKey = "moyai.last-bot"
export function rememberBot(id: string) {
  try { localStorage.setItem(lastBotKey, id) } catch { /* Bots then opens the first one. */ }
}
/** An archived or removed bot stops being where Bots opens. */
export function forgetBot(id: string) {
  try { if (localStorage.getItem(lastBotKey) === id) localStorage.removeItem(lastBotKey) } catch { /* Bots then checks the list first. */ }
}
function lastBot() {
  try { return localStorage.getItem(lastBotKey) } catch { return null }
}

export const botsKey = ["bots"]
/**
 * Every bot the signed-in person can use. Bots, the left bar and an open chat all read this one list,
 * so they share a request and each shows what the last one loaded while it reads again.
 * A list read in the last ten seconds is not read again only because another of them came on screen.
 * A change made here, a turn ending and opening a bot's settings still read it at once.
 */
export function useBotList(enabled = true) {
  return useQuery({ queryKey: botsKey, queryFn: () => api.listBots(), enabled, staleTime: 10_000 })
}

/** Opens a session, with a message ready to send when a new bot starts from an example. */
type OpenSession = (id: string, draft?: string) => void

function useBotChat(onOpenSession: OpenSession, sessions: Session[] = []) {
  const [error, setError] = React.useState("")
  const [opening, setOpening] = React.useState<string>()
  const open = async (bot: Bot, draft?: string) => {
    if (opening) return
    const known = botChat(bot.id, sessions)
    if (known) {
      // The session list already holds this chat, so it opens without asking for it.
      setError("")
      onOpenSession(known.id, draft)
      // Asking also gives the chat the bot's current name, which is all that is left to do here.
      if (!known.titleEdited && known.title !== bot.name) void api.openBotChat(bot.id).catch(() => {})
      return
    }
    setOpening(bot.id)
    setError("")
    try {
      const { session } = await api.openBotChat(bot.id)
      onOpenSession(session.id, draft)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setOpening(undefined) }
  }
  return { open, error, opening }
}

function useBots() {
  const { data, error, refetch } = useBotList()
  const load = React.useCallback(async () => { await refetch() }, [refetch])
  return { bots: data?.bots, error: error ? errorMessage(error) : "", load }
}

/** Archived bots, only when there are some. Their old chats still open without restoring them. */
function ArchivedBots({ bots, sessions, onOpenSession }: { bots: Bot[]; sessions: Session[]; onOpenSession: OpenSession }) {
  const [busy, setBusy] = React.useState<string>()
  const [error, setError] = React.useState("")
  if (!bots.length) return null
  const restore = async (bot: Bot) => {
    setBusy(bot.id)
    setError("")
    try {
      await api.updateBot(bot, { enabled: true })
      window.dispatchEvent(new Event("moyai:bots-updated"))
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(undefined) }
  }
  return <details className="bot-archived"><summary>Archived</summary>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {bots.map(bot => {
      const old = botChat(bot.id, sessions)
      return <div key={bot.id}><button type="button" disabled={!old} title={old ? undefined : "Restore this bot to chat with it"} onClick={() => old && onOpenSession(old.id)}>
        <BotAvatar bot={bot} /><span className="session-title">{bot.name}</span></button>
        <button type="button" className="bot-link" disabled={!!busy} aria-label={`Restore ${bot.name}`} onClick={() => void restore(bot)}>{busy === bot.id ? "Restoring…" : "Restore"}</button></div>
    })}
  </details>
}

/** The Bots page is the last bot you talked to. With no bots yet, it helps you make the first one. */
export function BotsHome({ accountId, sessions, toolsEnabled, onOpenSession }: {
  accountId: string | undefined; sessions: Session[]; toolsEnabled?: boolean
  onOpenSession: (id: string, options?: { draft?: string; replace?: boolean }) => void
}) {
  const { bots, error, load } = useBots()
  const [creating, setCreating] = React.useState<{ example?: BotExample }>()
  const redirect = useBotChat(id => onOpenSession(id, { replace: true }), sessions)
  const created = useBotChat((id, draft) => onOpenSession(id, { draft }))
  const enabled = bots?.filter(bot => bot.enabled)
  const last = lastBot()
  const target = enabled?.find(bot => bot.id === last) ?? enabled?.find(bot => bot.ownerId === accountId) ?? enabled?.[0]
  // Before the list has loaded, the last bot's chat in the session list is where Bots is going, so it opens without waiting.
  const ahead = !bots && !error && last ? botChat(last, sessions) : undefined
  const tried = React.useRef<string>(undefined)
  const left = React.useRef(false)
  // The list read again is often the same list, which draws nothing, so Retry asks for the draw that opens the chat.
  const [, retried] = React.useReducer((count: number) => count + 1, 0)
  const { open } = redirect
  React.useEffect(() => {
    // Making a first bot opens its chat itself, and one failed open waits for Retry. A chat opened ahead of the list is not opened twice.
    if (creating || left.current) return
    if (ahead) {
      left.current = true
      onOpenSession(ahead.id, { replace: true })
      return
    }
    if (!target || tried.current === target.id) return
    tried.current = target.id
    void open(target)
  })
  const failure = error || redirect.error
  if (failure) return <div className="management-panel"><div className="panel-content"><ErrorNotice>{failure}
    <Button variant="ghost" size="sm" onClick={() => { tried.current = undefined; retried(); void load() }}>Retry</Button></ErrorNotice></div></div>
  if (!bots || (target && !creating)) return <p className="loading-session" role="status">Opening bots…</p>
  return <section className="home"><div className="home-content first-bot">
    <h1>What should your first bot do?</h1>
    <div>
      <p>A bot is a teammate with one job. Pick one to start, or make your own.</p>
      {created.error && <ErrorNotice>{created.error}</ErrorNotice>}
      {botExamples.map(example => <button key={example.name} className="home-bot" onClick={() => setCreating({ example })}>
        <BotAvatar bot={{ avatarIcon: example.avatarIcon, avatarColor: "original" }} />
        <span><strong>{example.name}</strong><small>{example.summary}</small></span><ChevronRight size={16} aria-hidden /></button>)}
      <button className="home-bot" onClick={() => setCreating({})}>
        <span className="first-bot-own"><Plus size={18} aria-hidden /></span><span><strong>Make your own</strong></span><ChevronRight size={16} aria-hidden /></button>
      <ArchivedBots bots={bots.filter(bot => !bot.enabled)} sessions={sessions} onOpenSession={id => onOpenSession(id)} />
    </div>
  </div>
    {creating && <NewBot example={creating.example} toolsEnabled={toolsEnabled}
      onClose={() => setCreating(undefined)} onCreated={bot => { tried.current = bot.id; return created.open(bot, creating.example?.message) }} />}
  </section>
}

/** The caller's own bots for Home: undefined while loading, null when they could not be read. */
export function useHomeBots(onOpenSession: (id: string) => void) {
  const chat = useBotChat(onOpenSession)
  const [bots, setBots] = React.useState<Bot[] | null>()
  React.useEffect(() => {
    let revision = 0
    const load = () => {
      const request = ++revision
      setBots(undefined)
      void api.listBots("mine").then(({ bots }) => {
        if (request === revision) setBots(bots.filter(b => b.enabled).slice(0, 6))
      }).catch(() => { if (request === revision) setBots(null) })
    }
    load()
    window.addEventListener("moyai:bots-updated", load)
    return () => {
      revision++
      window.removeEventListener("moyai:bots-updated", load)
    }
  }, [])
  return { bots, chat }
}

export function HomeBots({ sessions, onCreate, onOpenSession }: { sessions: Session[]; onCreate: () => void; onOpenSession: (id: string) => void }) {
  const { bots, chat } = useHomeBots(onOpenSession)
  if (bots === undefined) return null
  return <section className="home-bots" aria-label="Your bots">
    <div className="home-bots-heading"><h2>Your bots</h2></div>
    {bots === null && <p className="management-muted">Couldn’t load bots. You can still start a session.</p>}
    {bots?.length === 0 && <button className="home-bot" onClick={onCreate}><span className="first-bot-own"><Plus size={18} aria-hidden /></span>
      <span><strong>Create your first bot</strong><small>A teammate with one job</small></span></button>}
    {bots?.map(bot => {
      const asking = botState(bot.id, sessions) === "Needs you"
      return <button key={bot.id} className="home-bot" disabled={Boolean(chat.opening)} onClick={() => void chat.open(bot)}>
        <BotAvatar bot={bot} />
        <span><strong>{bot.name}</strong>{asking ? <small data-tone="attention">Needs you{botChat(bot.id, sessions)?.needsYou && `: ${botChat(bot.id, sessions)!.needsYou}`}</small>
          : bot.description && <small>{bot.description}</small>}</span>
        {chat.opening === bot.id ? <LoaderCircle size={15} className="spinning" /> : <ArrowUpRight size={15} />}
      </button>
    })}
    {chat.error && <ErrorNotice>{chat.error}</ErrorNotice>}
  </section>
}

/** Bots on top, and the selected bot's sessions under them. */
export function BotSidebar({ botId, inChat, sessions, accountId, onOpenSession, onSearching, toolsEnabled, children }: {
  botId: string | undefined; inChat: boolean; sessions: Session[]; accountId?: string
  onOpenSession: OpenSession; toolsEnabled?: boolean
  /** Told while a search narrows the bots, for the phone menu, which scrolls this pane as part of itself. */
  onSearching?: (searching: boolean) => void
  /** The selected bot's sessions. */
  children: React.ReactNode
}) {
  const { bots, error, load } = useBots()
  const [actionError, setActionError] = React.useState("")
  const [creating, setCreating] = React.useState(false)
  const [search, setSearch] = React.useState<string>()
  const chat = useBotChat(onOpenSession, sessions)
  const term = search?.trim().toLowerCase() ?? ""
  const phone = usePhone()
  // On a phone the menu scrolls as a whole and keeps its own place. A search is another list.
  const botsScroll = useSidebarScroll(phone || term ? undefined : "bots")
  const searching = Boolean(term)
  // Before the browser paints and reports the shorter list's scroll, so the menu is no longer following by then.
  React.useLayoutEffect(() => {
    onSearching?.(searching)
    return () => onSearching?.(false)
  }, [searching, onSearching])
  const found = bots?.filter(bot => bot.enabled && `${bot.name} ${bot.description}`.toLowerCase().includes(term)) ?? []
  const mine = found.filter(bot => !accountId || bot.ownerId === accountId)
  const shared = found.filter(bot => accountId && bot.ownerId !== accountId)
  const row = (bot: Bot) => {
    return <BotRow key={bot.id} bot={bot} accountId={accountId} state={botState(bot.id, sessions)}
      current={inChat && botId === bot.id} disabled={Boolean(chat.opening)} onOpen={() => void chat.open(bot)}
      onRefresh={load} onError={setActionError} />
  }
  return <>
    <header>
      <h2>Bots</h2>
      <Button variant="ghost" size="icon" aria-label="Search bots" title="Search bots" aria-expanded={search !== undefined}
        onClick={() => setSearch(search === undefined ? "" : undefined)}><Search size={16} /></Button>
      <Button variant="ghost" size="icon" aria-label="New bot" title="New bot" onClick={() => setCreating(true)}><Plus size={17} /></Button>
    </header>
    {search !== undefined && <label className="sidebar-link sidebar-search"><Search size={14} aria-hidden />
      <input type="search" autoFocus aria-label="Search bots" placeholder="Search bots" value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setSearch(undefined) } }} /></label>}
    {(actionError || error || chat.error) && <ErrorNotice>{actionError || error || chat.error}</ErrorNotice>}
    <div className="bot-sidebar-list" ref={botsScroll}>
      {mine.map(row)}
      {shared.length > 0 && <><h3>Shared with me</h3>{shared.map(row)}</>}
      {term && !found.length && <p role="status">No matching bots</p>}
      {!term && <ArchivedBots bots={bots?.filter(bot => !bot.enabled) ?? []} sessions={sessions} onOpenSession={onOpenSession} />}
    </div>
    <div className="bot-sidebar-sessions">
      <h3>Sessions from {bots?.find(bot => bot.id === botId)?.name ?? "this bot"}</h3>
      {children}
    </div>
    {creating && <NewBot toolsEnabled={toolsEnabled} onClose={() => setCreating(false)} onCreated={bot => chat.open(bot)} />}
  </>
}
