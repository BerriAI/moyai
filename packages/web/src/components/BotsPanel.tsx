import React from "react"
import { ArrowRight, Bot as BotIcon, Check, ChevronLeft, MessageSquare, Plus, Search, Settings2 } from "lucide-react"
import type { Bot, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { BotAvatar, BOT_COLORS, BOT_ICONS } from "./BotAvatar"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import "./bots.css"

type BotDraft = Pick<Bot, "name" | "description" | "systemPrompt" | "avatarIcon" | "avatarColor">
const TEMPLATES: Array<BotDraft & { id: string; example: string }> = [
  { id: "engineer", name: "Product Engineer", description: "Turn ideas and bug reports into thoughtful, tested changes.", avatarIcon: "code", avatarColor: "blue", systemPrompt: "You are a product engineer. Understand the requested outcome and inspect the relevant code before making changes. Preserve existing patterns, make focused changes, and verify the result with appropriate tests. Summarize what changed and any remaining decisions.", example: "Add keyboard shortcuts to the command menu." },
  { id: "reviewer", name: "Code Reviewer", description: "Catch correctness issues and edge cases before they ship.", avatarIcon: "shield", avatarColor: "teal", systemPrompt: "Review changes for correctness, security, and regressions. Read the surrounding code and relevant tests. Prioritize actionable findings with file locations and concrete scenarios. Explain the impact and a practical fix. Avoid style-only feedback unless it prevents a real problem.", example: "Review the latest pull request for regressions." },
  { id: "ci", name: "CI Doctor", description: "Investigate failing checks and get builds back to green.", avatarIcon: "terminal", avatarColor: "amber", systemPrompt: "Investigate failing tests and builds. Reproduce the failure when possible, distinguish flaky tests from regressions, and fix the underlying cause. Keep the change focused, rerun the relevant checks, and report the result with evidence.", example: "Find out why the integration tests are failing." },
  { id: "migration", name: "Migration Engineer", description: "Plan and carry out upgrades in small, verifiable steps.", avatarIcon: "workflow", avatarColor: "violet", systemPrompt: "Help plan and execute code migrations and upgrades. Inventory affected code, identify compatibility risks, and propose incremental changes. Preserve behavior, update relevant tests and documentation, and verify each step before proceeding.", example: "Upgrade our API client and update its callers." },
  { id: "docs", name: "Documentation Writer", description: "Keep guides and examples aligned with the code.", avatarIcon: "sparkles", avatarColor: "rose", systemPrompt: "Write clear, accurate documentation grounded in the current code. Start with the reader's task, provide runnable examples, and make prerequisites explicit. Check existing conventions and links. Do not invent functionality or claim unverified behavior.", example: "Document the new authentication flow." },
  { id: "custom", name: "", description: "", avatarIcon: "bot", avatarColor: "slate", systemPrompt: "", example: "Give your bot a role and instructions of its own." },
]

function BotEditor({ open, onClose, bot, onSaved }: { open: boolean; onClose: () => void; bot?: Bot; onSaved: (bot: Bot) => void }) {
  const [step, setStep] = React.useState(bot ? 1 : 0)
  const [templateId, setTemplateId] = React.useState("engineer")
  const [search, setSearch] = React.useState("")
  const [draft, setDraft] = React.useState<BotDraft>(bot ?? TEMPLATES[0])
  const [busy, setBusy] = React.useState(false)
  const [limit, setLimit] = React.useState(String(bot?.maxChildSessions ?? 5))
  const [enabled, setEnabled] = React.useState(bot?.enabled ?? true)
  const [error, setError] = React.useState("")
  const template = TEMPLATES.find((item) => item.id === templateId)!
  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!draft.name.trim() || busy) return
    setBusy(true); setError("")
    try {
      const body = { name: draft.name.trim(), description: draft.description.trim(), systemPrompt: draft.systemPrompt, avatarIcon: draft.avatarIcon, avatarColor: draft.avatarColor, enabled, maxChildSessions: Number(limit) }
      const res = bot ? await api.updateBot(bot.id, body) : await api.createBot(body)
      onSaved(res.bot); onClose()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <ManagementDialog open={open} onOpenChange={(value) => { if (!value && !busy) onClose() }} wide
    title={bot ? "Edit your bot" : step === 0 ? "What will your bot do?" : "Make it your own"}
    description={bot ? "Update its identity and reusable instructions." : step === 0 ? "Start with a role, then tailor it to the way you work." : "Give your bot a name and instructions. You can change these later."}
    footer={step === 0 ? <><span className="bot-step">1 of 2 · Choose a role</span><Button onClick={() => setStep(1)}>Continue <ArrowRight size={15} /></Button></> : <>
      {!bot && <Button variant="ghost" disabled={busy} onClick={() => setStep(0)}><ChevronLeft size={15} /> Back</Button>}
      <span className="bot-step">{bot ? "" : "2 of 2 · Customize"}</span>
      <Button type="submit" form="bot-editor" disabled={busy || !draft.name.trim()}>{busy ? "Saving…" : bot ? "Save changes" : "Create bot"}</Button>
    </>}>
    <div className="bot-creation-layout">
      <aside className="bot-preview">
        <BotAvatar bot={step === 0 ? template : draft} large />
        <h3>{(step === 0 ? template.name : draft.name) || "Your bot"}</h3>
        <p>{(step === 0 ? template.description : draft.description) || "A little context makes your bot easy to recognize."}</p>
        {step === 0 && <div className="bot-preview-example"><span>Try asking</span><p>“{template.example}”</p></div>}
        {step === 1 && <span className="bot-preview-caption">Ready when you need a hand</span>}
      </aside>
      {step === 0 ? <div className="bot-template-picker">
        <SearchField value={search} onChange={setSearch} placeholder="Search templates" />
        <div className="bot-template-list" role="group" aria-label="Bot templates">
          {TEMPLATES.filter((t) => `${t.name} ${t.description} ${t.id === "custom" ? "Start from scratch" : ""}`.toLowerCase().includes(search.toLowerCase())).map((t) => <button key={t.id} type="button" className={`bot-template ${templateId === t.id ? "selected" : ""}`} aria-pressed={templateId === t.id} onClick={() => { if (templateId !== t.id) { setTemplateId(t.id); setDraft(t) } }}>
            {t.id === "custom" ? <span className="bot-avatar bot-color-slate"><Plus size={21} /></span> : <BotAvatar bot={t} />}
            <span><strong>{t.name || "Start from scratch"}</strong><small>{t.description || "Define your own role and instructions."}</small></span>
            {templateId === t.id && <Check className="bot-template-check" size={16} />}
          </button>)}
          {TEMPLATES.every((t) => !`${t.name} ${t.description} ${t.id === "custom" ? "Start from scratch" : ""}`.toLowerCase().includes(search.toLowerCase())) && <p className="management-muted">No matching templates. Try another search.</p>}
        </div>
      </div> : <form id="bot-editor" className="management-form" onSubmit={(e) => void save(e)}>
        {error && <ErrorNotice>{error}</ErrorNotice>}
        <Field label="Name"><input autoFocus required maxLength={80} placeholder="e.g. Product Engineer" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></Field>
        <Field label="Description" hint="A short summary shown in your bot list."><input maxLength={240} placeholder="What does this bot help with?" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} /></Field>
        <div className="bot-appearance"><span className="bot-field-label">Icon & color</span><div className="bot-icon-options" role="group" aria-label="Bot icon">{Object.entries(BOT_ICONS).map(([key, Icon]) => <button type="button" key={key} className={draft.avatarIcon === key ? "selected" : ""} aria-label={`${key} icon`} aria-pressed={draft.avatarIcon === key} onClick={() => setDraft({ ...draft, avatarIcon: key as Bot["avatarIcon"] })}><Icon size={20} /></button>)}</div>
        <div className="bot-color-options" role="group" aria-label="Bot color">{BOT_COLORS.map((color) => <button key={color} type="button" className={`bot-color-${color} ${draft.avatarColor === color ? "selected" : ""}`} aria-label={`${color} color`} aria-pressed={draft.avatarColor === color} onClick={() => setDraft({ ...draft, avatarColor: color })}><span />{draft.avatarColor === color && <Check size={12} />}</button>)}</div></div>
        <Field label="Instructions" hint="Applied to chat messages and background tasks."><textarea rows={5} placeholder="Describe its role, how it should work, and what a good result looks like…" value={draft.systemPrompt} onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })} /></Field>
        <Field label="Concurrent background tasks" hint="Includes automations. Set to 0 to allow chat only.">
          <input type="number" min={0} required value={limit} onChange={event => setLimit(event.target.value)} />
        </Field>
        {bot && <label className="bot-enabled"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /><span>Available for chats and tasks</span></label>}
      </form>}
    </div>
  </ManagementDialog>
}

// A lost response can be retried from either composer without starting a second task.
export function useDelegateTask() {
  const pending = React.useRef<{ prompt: string; key: string } | null>(null)
  return async (botId: string, prompt: string, parentSessionId?: string) => {
    if (pending.current?.prompt !== prompt) pending.current = { prompt, key: crypto.randomUUID() }
    const task = await api.delegateBot(botId, prompt, pending.current.key, parentSessionId)
    pending.current = null
    return task.session
  }
}

export function BotTaskDialog({ bot, onClose, onOpenSession }: { bot: Bot | null; onClose: () => void; onOpenSession: (id: string) => void }) {
  const [prompt, setPrompt] = React.useState("")
  const delegate = useDelegateTask()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => { setPrompt(""); setError("") }, [bot?.id])
  const start = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!bot || !prompt.trim() || busy) return
    setBusy(true); setError("")
    try {
      const session = await delegate(bot.id, prompt.trim())
      onClose()
      onOpenSession(session.id)
    }
    catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <ManagementDialog open={Boolean(bot)} onOpenChange={(value) => { if (!value && !busy) onClose() }} title={`Work with ${bot?.name ?? "your bot"}`} description="The task runs in a separate session and reports back to your bot chat."
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button form="bot-task" type="submit" disabled={busy || !prompt.trim()}>{busy ? "Starting…" : "Start session"}<ArrowRight size={15} /></Button></>}>
    {bot && <form id="bot-task" className="management-form" onSubmit={(e) => void start(e)}><div className="bot-task-identity"><BotAvatar bot={bot} /><div><strong>{bot.name}</strong><p>{bot.description || "Your reusable bot"}</p></div></div>{error && <ErrorNotice>{error}</ErrorNotice>}<Field label="What would you like done?"><textarea autoFocus required rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe the outcome, relevant context, and how to verify it…" /></Field>{bot.systemPrompt && <details className="management-details"><summary>Bot instructions</summary><p className="bot-instructions-preview">{bot.systemPrompt}</p></details>}</form>}
  </ManagementDialog>
}

function useBotChat(onOpenSession: (id: string) => void) {
  const [error, setError] = React.useState("")
  const open = async (bot: Bot) => {
    setError("")
    try {
      const { session } = await api.openBotChat(bot.id)
      onOpenSession(session.id)
    } catch (err) {
      setError(errorMessage(err))
    }
  }
  return { open, error }
}

export function BotsPanel({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const chat = useBotChat(onOpenSession)
  const [bots, setBots] = React.useState<Bot[]>([])
  const [search, setSearch] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [editing, setEditing] = React.useState<Bot | "new" | null>(null)
  const [active, setActive] = React.useState<Bot | null>(null)
  const load = React.useCallback(async () => {
    setLoading(true); setError("")
    try { setBots((await api.listBots()).bots) } catch (e) { setError(errorMessage(e)) } finally { setLoading(false) }
  }, [])
  React.useEffect(() => { void load() }, [load])
  const filtered = bots.filter((b) => `${b.name} ${b.description}`.toLowerCase().includes(search.toLowerCase()))
  return <div className="management-panel"><div className="panel-content">
    <PanelHeader title="Your bots" description="A familiar team for the work you do again and again."><Button onClick={() => setEditing("new")}><Plus size={16} />Create bot</Button></PanelHeader>
    {error && <ErrorNotice>{error}<br /><Button variant="outline" onClick={() => void load()}>Try again</Button></ErrorNotice>}
    {chat.error && <ErrorNotice>{chat.error}</ErrorNotice>}
    {loading ? <div className="bot-loading" role="status">Loading your bots…</div> : error && bots.length === 0 ? null : bots.length === 0 ? <EmptyState icon={BotIcon} title="Make room for your first bot" description="Choose a role, give it a name, and save instructions you can use for every task."><Button onClick={() => setEditing("new")}><Plus size={16} />Create bot</Button></EmptyState> : <>
      <div className="management-toolbar"><SearchField value={search} onChange={setSearch} placeholder="Search your bots" /><span className="management-count">{bots.length} {bots.length === 1 ? "bot" : "bots"}</span></div>
      <div className="bot-collection">{filtered.map((bot) => <article key={bot.id} className="bot-card">
        <div className="bot-card-top"><BotAvatar bot={bot} /><Button variant="ghost" size="icon" aria-label={`Edit ${bot.name}`} onClick={() => setEditing(bot)}><Settings2 size={16} /></Button></div>
        <button className="bot-card-title" disabled={!bot.enabled} onClick={() => void chat.open(bot)}>{bot.name}</button><p>{bot.description || bot.systemPrompt || "A reusable bot, ready for your next task."}</p>
        <div className="bot-card-footer">
          <Button variant="ghost" disabled={!bot.enabled || !bot.maxChildSessions} onClick={() => setActive(bot)}>
            {bot.enabled ? "Start task" : "Disabled"}
          </Button>
          <Button size="sm" disabled={!bot.enabled} onClick={() => void chat.open(bot)}><MessageSquare size={14} /> Chat</Button>
        </div>
      </article>)}</div>
      {!filtered.length && <EmptyState icon={Search} title="No bots found" description="Try a different name or description." />}
    </>}
  </div>{editing && <BotEditor key={editing === "new" ? "new" : editing.id} open onClose={() => setEditing(null)} bot={editing === "new" ? undefined : editing} onSaved={(saved) => { setBots((old) => [saved, ...old.filter((b) => b.id !== saved.id)]); window.dispatchEvent(new Event("moyai:bots-updated")) }} />}<BotTaskDialog bot={active} onClose={() => setActive(null)} onOpenSession={onOpenSession} /></div>
}

export function HomeBots({ sessions, onViewAll, onOpenSession }: { sessions: Session[]; onViewAll: () => void; onOpenSession: (id: string) => void }) {
  const chat = useBotChat(onOpenSession)
  const [bots, setBots] = React.useState<Bot[]>([])
  React.useEffect(() => {
    let mounted = true
    const load = () => void api.listBots().then((r) => { if (mounted) setBots(r.bots.filter((b) => b.enabled).slice(0, 6)) }).catch(() => {})
    load(); window.addEventListener("moyai:bots-updated", load)
    return () => { mounted = false; window.removeEventListener("moyai:bots-updated", load) }
  }, [])
  return <section className="home-bots" aria-label="Your bots"><div className="home-bots-heading"><h2>Your bots</h2><button onClick={onViewAll}>{bots.length ? "View all" : "Create a bot"}<ArrowRight size={13} /></button></div>
    {bots.length ? <div className="home-bot-list">{bots.map((bot) => {
      const recent = sessions.filter((s) => s.botId === bot.id && !s.isBotChat).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
      return <button key={bot.id} className="home-bot" onClick={() => void chat.open(bot)}><BotAvatar bot={bot} /><span><strong>{bot.name}</strong><small>{recent?.title || bot.description || "Ready for your next task"}</small></span></button>
    })}</div> : <p className="management-muted">Save a role and instructions for work you do often.</p>}
    {chat.error && <ErrorNotice>{chat.error}</ErrorNotice>}
  </section>
}
