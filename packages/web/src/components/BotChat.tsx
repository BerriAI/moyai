import React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { BookOpenText, ChartLine, KeyRound, Settings, Wrench } from "lucide-react"
import { canEditBot, currentOutcome, type Bot, type Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, ApiError } from "../v2-api"
import { BotAccessSettings } from "./BotAccess"
import { BotAvatar, BotAvatarPicker } from "./BotAvatar"
import { BotGitHubIdentity } from "./BotGitHubIdentity"
import { BotOutcome } from "./BotOutcome"
import { botsKey, forgetBot, rememberBot, useBotList } from "./BotsPanel"
import { BotSlackButton } from "./BotSlack"
import { BotTools } from "./BotTools"
import { SecretList } from "./SecretList"
import { KnowledgePanel } from "./KnowledgeSettings"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { outcomesKey, useOutcomes } from "./OutcomesPanel"

type BotView = "outcome" | "settings"
const settingsTabs = ["General", "Tools", "Secrets", "Knowledge"] as const
const settingsIcons = { General: Settings, Knowledge: BookOpenText, Tools: Wrench, Secrets: KeyRound }

/** `running` matters because a turn is when the bot sets itself up: read its name, job and outcome again as one ends. */
export function useBotChatView(session: Session | null, running: boolean, toolsEnabled: boolean) {
  const botId = session?.isBotChat ? session.botId ?? undefined : undefined
  const queryClient = useQueryClient()
  const [view, setView] = React.useState<BotView | null>(null)
  // The left bar and the Bots page read the same list, so a chat opened from either has its bot without asking again.
  const list = useBotList(Boolean(botId))
  const bot = botId ? list.data?.bots.find(item => item.id === botId) : undefined
  // A list still being read may be about to name this bot. Its read time draws again when that read ends, even with the same list.
  const settled = list.dataUpdatedAt > 0 && queryClient.getQueryState(botsKey)?.fetchStatus !== "fetching"
  // A list read before this chat opened, or already on its way then, may be older than its bot. The chat calls its bot gone
  // only when the list on screen is one it read itself, and a read that failed is nobody's word.
  const missing = Boolean(botId) && settled && !bot
  const [own, setOwn] = React.useState<{ botId: string; at: number }>()
  const confirmed = missing && own !== undefined && own.botId === botId && own.at === list.dataUpdatedAt
  const botError = !botId ? "" : list.error ? errorMessage(list.error) : confirmed ? "Bot not found." : ""
  const { refetch } = list
  // What the chat's own reads are doing, for the effect below, which can run before their answer is drawn.
  const reading = React.useRef<{ busy: number; at?: number; asked?: string }>({ busy: 0 })
  const loadBot = React.useCallback(async () => {
    if (!botId) return
    reading.current.busy++
    try {
      // Starting a read drops one already on its way, so this is the list as it is now.
      const result = await refetch()
      if (!result.isSuccess) return
      reading.current.at = result.dataUpdatedAt
      setOwn({ botId, at: result.dataUpdatedAt })
    } finally { reading.current.busy-- }
  }, [botId, refetch])
  const listedAt = list.dataUpdatedAt
  React.useEffect(() => {
    const state = reading.current
    if (!missing || confirmed || state.busy || state.at === listedAt) return
    // Once for each list that leaves the bot out: after a failed read, Retry and opening the bot's settings read again.
    const key = `${botId} ${listedAt}`
    if (state.asked === key) return
    state.asked = key
    void loadBot()
  }, [missing, confirmed, botId, listedAt, loadBot])
  const setBot = React.useCallback((saved: Bot) => {
    queryClient.setQueryData<Awaited<ReturnType<typeof api.listBots>>>(botsKey, current => current && { ...current, bots: current.bots.map(item => item.id === saved.id ? saved : item) })
  }, [queryClient])
  const owner = !!bot && bot.ownerId === session?.userId
  const { outcomes } = useOutcomes(botId && owner ? session?.userId : undefined)
  const last = React.useRef({ botId, running })
  React.useEffect(() => {
    const before = last.current
    last.current = { botId, running }
    // Opening reads the bot and its outcome by itself, mid-turn included. After that they are read again as a turn ends.
    if (!botId || running || before.botId !== botId || !before.running) return
    void queryClient.invalidateQueries({ queryKey: botsKey })
    void queryClient.invalidateQueries({ queryKey: outcomesKey })
  }, [botId, queryClient, running])
  // Bots opens the last bot talked to. An archived or removed one still shows its old chat, but is not where Bots goes next.
  const state = bot ? bot.enabled ? "usable" : "gone" : confirmed ? "gone" : "unread"
  React.useEffect(() => {
    if (!botId || state === "unread") return
    if (state === "usable") rememberBot(botId)
    else forgetBot(botId)
  }, [botId, state])
  // A person's chat with a bot carries the bot's name, and asking for the chat is what writes it. Opening a chat the session
  // list holds does not ask, so a chat whose bot was renamed since asks here, once for each name.
  const stale = bot?.enabled && session && !session.sharedBy && !session.titleEdited && session.title !== bot.name ? `${session.id} ${bot.name}` : undefined
  const renamed = React.useRef<string>(undefined)
  React.useEffect(() => {
    if (!botId || !stale || renamed.current === stale) return
    renamed.current = stale
    void api.openBotChat(botId).catch(() => {})
  }, [botId, stale])
  const mine = outcomes?.filter(item => item.botId === botId) ?? []
  const outcome = currentOutcome(mine) ?? mine[0]
  return { bot, setBot, owner, toolsEnabled, view, select: setView, loadBot, botError,
    outcome, earlier: mine.filter(item => item !== outcome) }
}

export type BotChatView = ReturnType<typeof useBotChatView>

export function BotChatControls({ model, sessionId, panelObscured, onSelect }: {
  model: BotChatView; sessionId: string; panelObscured: boolean; onSelect: (view: BotView | null) => void
}) {
  const { bot, owner, outcome } = model
  const open = !panelObscured && model.view === "outcome"
  return <div className="bot-chat-controls" data-outcome={outcome ? "" : undefined}>
    {outcome && <Button variant={open ? "secondary" : "ghost"} size="sm" aria-expanded={open}
      onClick={() => onSelect(open ? null : "outcome")}><ChartLine />Outcome</Button>}
    {owner && bot?.enabled && !bot.incognito && <BotSlackButton key={bot.id} bot={bot} sessionId={sessionId} />}
    <Button variant="ghost" size="sm" onClick={() => onSelect("settings")}><Settings /><span>Settings</span></Button>
  </div>
}

export function BotChatSurface({ model, session, onOpenAutomations, onOpenOutcome, isAdmin, onOpenGatewaySettings }: {
  model: BotChatView; session: Session; onOpenAutomations: () => void; onOpenOutcome: (id: string) => void
  isAdmin?: boolean; onOpenGatewaySettings?: () => void
}) {
  if (model.view === "settings") return <BotSettings model={model} session={session} isAdmin={isAdmin} onOpenGatewaySettings={onOpenGatewaySettings} />
  if (model.view !== "outcome" || !model.bot || !model.outcome) return null
  return <BotOutcome bot={model.bot} outcome={model.outcome} earlier={model.earlier} onClose={() => model.select(null)}
    onOpenAutomations={onOpenAutomations} onOpenOutcome={onOpenOutcome} />
}

type General = Pick<Bot, "name" | "description" | "avatarIcon" | "avatarColor" | "systemPrompt">
const generalOf = ({ name, description, avatarIcon, avatarColor, systemPrompt }: General): General => ({ name, description, avatarIcon, avatarColor, systemPrompt })
const same = (a: General, b: General) => JSON.stringify(generalOf(a)) === JSON.stringify(generalOf(b))

/** Another saved version, shown so someone can compare before choosing. */
function Version({ summary, settings }: { summary: string; settings: General }) {
  return <details className="management-details" open>
    <summary>{summary}</summary>
    <dl className="bot-details">
      <dt>Avatar</dt><dd><BotAvatar bot={settings} /></dd><dt>Name</dt><dd>{settings.name}</dd>
      <dt>Summary</dt><dd>{settings.description || "None"}</dd>
      <dt>Job</dt><dd className="bot-instructions-preview">{settings.systemPrompt || "None"}</dd>
    </dl>
  </details>
}

function BotSecrets({ botId }: { botId: string }) {
  const load = React.useCallback(() => api.botSecretNames(botId), [botId])
  const change = React.useCallback((name: string, value: string | null) => api.changeBotSecret(botId, name, value), [botId])
  return <div className="bot-general">
    <p className="management-muted">Its automations and your own chats with it get these as MOYAI_SECRET_&lt;NAME&gt;. Other people’s chats with it don’t. Only you can change them, and saved values can’t be viewed here. Anyone who can edit an automation that runs this bot can make it use or show them.</p>
    <SecretList load={load} change={change} />
  </div>
}

function BotSettings({ model, session, isAdmin, onOpenGatewaySettings }: {
  model: BotChatView; session: Session; isAdmin?: boolean; onOpenGatewaySettings?: () => void
}) {
  const { bot, setBot, select, owner, loadBot } = model
  const [tab, setTab] = React.useState<typeof settingsTabs[number]>("General")
  const [draft, setDraft] = React.useState<General>()
  const [toolDraft, setToolDraft] = React.useState<Bot["mcpAccess"]>()
  // The version the draft was started from. After someone else saves first, the latest one is shown beside it.
  const [base, setBase] = React.useState<Bot>()
  const [conflict, setConflict] = React.useState(false)
  const [archiving, setArchiving] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  // The bot edits itself in chat, so read it again on opening.
  React.useEffect(() => { void loadBot() }, [loadBot])
  const editable = bot && canEditBot(bot, session.userId)
  const theirs = owner && bot?.workspaceEdit
  const visibleTabs = settingsTabs.filter(label => label === "General" || (label === "Knowledge" ? bot?.enabled : owner && (label === "Secrets" || model.toolsEnabled)))
  const activeTab = visibleTabs.includes(tab) ? tab : "General"
  const general = draft ?? (bot && generalOf(bot))
  const changed = Boolean(bot && draft && !same(draft, base ?? bot))
  const edit = (change: Partial<General>) => {
    if (!bot || !general) return
    if (!draft) setBase(bot)
    setDraft({ ...general, ...change })
  }
  async function update(settings: Parameters<typeof api.updateBot>[1], on = bot) {
    if (!on || busy) return false
    setBusy(true)
    setError("")
    try {
      const { bot: saved } = await api.updateBot(on, settings)
      setBot(saved)
      // Saving something else moves a waiting draft to the new version, unless the bot's
      // general settings changed too. Then saving the draft must stop and show both.
      setBase(current => current && same(current, saved) ? saved : current)
      window.dispatchEvent(new Event("moyai:bots-updated"))
      return true
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) { await loadBot(); setConflict(true) }
      setError(errorMessage(cause))
      return false
    } finally { setBusy(false) }
  }
  async function saveGeneral() {
    if (!draft?.name.trim()) return
    if (await update({ ...draft, name: draft.name.trim(), description: draft.description.trim() }, conflict ? bot : base)) {
      setDraft(undefined)
      setBase(undefined)
      setConflict(false)
    }
  }
  const saving = activeTab === "Tools" ? toolDraft !== undefined : changed
  return <>
    <ManagementDialog open wide title={bot?.name ?? session.title} icon={bot && <BotAvatar bot={bot} />}
      onOpenChange={open => { if (!open && !busy) select(null) }} footer={saving && (activeTab === "General" || activeTab === "Tools") ? <>
        <Button variant="ghost" disabled={busy} onClick={() => { setDraft(undefined); setBase(undefined); setConflict(false); setToolDraft(undefined); setError("") }}>Discard</Button>
        <Button disabled={busy || (activeTab === "General" && !draft?.name.trim())} onClick={() => void (activeTab === "Tools"
          ? update({ mcpAccess: toolDraft }).then(ok => { if (ok) setToolDraft(undefined) }) : saveGeneral())}>{busy ? "Saving…" : "Save"}</Button>
      </> : <Button onClick={() => select(null)}>Done</Button>}>
      {visibleTabs.length > 1 && <div className="management-filters bot-settings-tabs" role="group" aria-label="Bot settings">
        {visibleTabs.map(label => {
          const Icon = settingsIcons[label]
          return <button key={label} aria-pressed={activeTab === label} onClick={() => setTab(label)}><Icon size={16} />{label}</button>
        })}
      </div>}
      {!bot || !general ? model.botError ? <ErrorNotice>{model.botError}<Button variant="ghost" onClick={() => void loadBot()}>Retry</Button></ErrorNotice>
        : <p className="management-muted" role="status">Loading settings…</p>
        : activeTab === "Knowledge" ? <KnowledgePanel key={bot.id} scopedBot={{ id: bot.id, name: bot.name }} isAdmin={isAdmin}
          onOpenGatewaySettings={onOpenGatewaySettings ? () => { select(null); onOpenGatewaySettings() } : undefined} />
        : activeTab === "Secrets" ? <BotSecrets key={bot.id} botId={bot.id} />
        : activeTab === "Tools" ? <div className="bot-general">
          <BotTools value={toolDraft ?? bot.mcpAccess ?? "all"} onChange={setToolDraft} disabled={busy} />
          {error && <ErrorNotice>{error}</ErrorNotice>}
        </div>
        : <div className="bot-general">
          {error && !archiving && <ErrorNotice>{error}</ErrorNotice>}
          {conflict && <Version summary="Latest saved version" settings={bot} />}
          {theirs && <>
            <p>People in your workspace edited this bot. Their chats use that version. Your chats, Slack replies and automations use yours, below, until you choose one.</p>
            <Version summary="Workspace version" settings={theirs} />
            <div className="management-actions">
              <Button size="sm" disabled={busy} onClick={() => { const { updatedAt: expectedWorkspaceEdit, ...settings } = theirs; void update({ ...settings, expectedWorkspaceEdit }) }}>Use the workspace version</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void update({ workspaceEdit: null, expectedWorkspaceEdit: theirs.updatedAt })}>Keep my version for everyone</Button>
            </div>
          </>}
          {editable ? <>
            <div className="bot-identity"><BotAvatar bot={general} />
              <Field label="Name"><input required maxLength={80} disabled={busy || !!theirs} value={general.name} onChange={event => edit({ name: event.target.value })} /></Field></div>
            {!theirs && <BotAvatarPicker bot={general} onChange={edit} />}
            <Field label="Job" hint="The bot writes this from your chat. Change it here, or tell the bot."><textarea rows={6} disabled={busy || !!theirs} value={general.systemPrompt}
              onChange={event => edit({ systemPrompt: event.target.value })} /></Field>
            <Field label="One-line summary"><input maxLength={240} disabled={busy || !!theirs} value={general.description} onChange={event => edit({ description: event.target.value })} /></Field>
          </> : <p className="management-muted">{bot.description || "You can chat with this bot. Only its owner can change it."}</p>}
          {owner && <>
            <BotAccessSettings bot={bot} busy={busy} update={update} refresh={() => void loadBot()} />
            <BotGitHubIdentity bot={bot} busy={busy} update={update} />
            {bot.enabled ? <div><Button variant="outline" size="sm" disabled={busy} onClick={() => setArchiving(true)}>Archive bot</Button></div>
              : <div className="management-actions"><span className="management-muted">This bot is archived.</span>
                <Button size="sm" disabled={busy} onClick={() => void update({ enabled: true })}>Restore bot</Button></div>}
          </>}
        </div>}
    </ManagementDialog>
    {archiving && <ManagementDialog open title="Archive bot?" onOpenChange={open => { if (!open && !busy) setArchiving(false) }}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setArchiving(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void update({ enabled: false }).then(ok => { if (ok) setArchiving(false) })}>{busy ? "Archiving…" : "Archive bot"}</Button></>}>
      <p>This stops new work. Its sessions, secrets and Slack app stay in place, and you can restore it from the bots list.</p>{error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
  </>
}
