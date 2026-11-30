import { appPath } from "./api"
import { SlackMessage } from "./messages/slack-content"
import React, { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { Send, Bug, Download, FileText, Check, Clock, ExternalLink, Inbox, Link2, ListTodo, LockKeyhole, LogOut, Menu, MessageCircleQuestion, MessageSquare, PanelRight, Plus, Search, Settings, Square, SquarePen, Users, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { SkillComposer } from "./messages/skill-composer"
import { GoalChip, GoalEditor, GoalMessageLabel, GoalPanel, goalCommandAction, type Goal } from "./messages/goal"
import { SkillMessage } from "./messages/skill-content"
import { SkillMarkdown, SkillMarkdownProvider } from "./messages/skill-markdown"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import "@/theme.css"
import "./style.css"
import "./product-shell.css"
import { csrfToken, setCsrf } from "./api"
import { createBotSessionMessage, getMe, listPullRequestStatuses, startGoogleSignIn, startOktaSignIn, type Me, type PullRequestStatus } from "./generated/api"
import { cancelQueuedTurn, createSession, createSessionAnswer, createSessionMessage, getAuthConfig, getSession, listConnections, listSessions, loginWithPassword, logout, retrySlackDelivery, steerQueuedTurn, stopSession, updateQueuedTurn, type AuthConfig, type ConnectionView, type PendingRequests as Pending } from "./generated/api"
import { listHistorySessions, searchHistory } from "./generated/api"
import { downloadDebugTrace } from "./debug-trace"
import { FailureBanner } from "./messages/failure-banner"
import { AttachButton, AttachmentPreviews, useAttachments, useFileDrop, FileDropOverlay } from "./messages/attachments"
import slackLogo from "./assets/slack-logo.svg"
import { Home } from "./home"
import { MoyaiBrand, SidebarToggle } from "./brand"
import { initializeAppearance } from "./appearance"
import { AppearanceToggle } from "./appearance-toggle"
import { SpaceBackdrop } from "./space-backdrop"
import { activeSession, pollVisible } from "./polling"
import { SessionSidebar } from "./navigation/sidebar"
import { SessionActionsProvider, SessionMenu, useSessionActions } from "./navigation/session-actions"
import { sessionIsReadOnly, sessionKey } from "./conversations/session-list"
import { SessionTitle } from "./navigation/session-title"
import { sessionCreatedByMe } from "./navigation/sidebar-drag"
import { useSessionUpdates } from "./conversations/use-session-updates"
import { useSessionInventory } from "./conversations/use-session-inventory"
import { useConversationLifecycle, type ConversationView as View } from "./conversations/use-conversation-lifecycle"
import { sessionReferenceHash, continuationReference, type SessionReference } from "./history/session-reference"
import { WorkspaceOverview, SubagentPanel, WorkspaceResourceProvider, WorkspaceMenuKey } from "./workspace/workspace"
import { SwarmPanel } from "./workspace/swarm"
import { PullRequestPanel } from "./workspace/pull-request"
import { reviewLabels } from "./workspace/review-labels"
import { FilesPanel, OutputPanel } from "./workspace/output"
import { PanelTabs, emptyPanelState, panelReducer, type AddTabKind, type PanelAction } from "./workspace/panel-tabs"
import type { ActionSelection, OutputResource, WorkspaceTab } from "./workspace/workspace-types"
import { CommandPalette, COMMAND_PALETTE_ID, type PaletteCurrentSession, type PaletteSearchAdapter } from "./navigation/command-palette"
import { liveFinalAnswer, mergeActivity, type ActivityEvent } from "./conversations/live-transcript"
import { TurnProgress, toolLabel } from "./messages/turn-progress"
import { ActionPanel } from "./workspace/action-panel"
import { useWorkProgress } from "./conversations/use-work-progress"
import { currentWorkTool, orderedWorkMessages, unanchoredWorkSegments, workSegments, type WorkSegment } from "./conversations/work-timeline"
import { PanelRatioProvider, PanelResizeHandle } from "./workspace/panel-resize"
import { SidebarResizeHandle } from "./navigation/sidebar-resize"
import { WorkspaceOverlay, WorkspaceOverlayContent, WorkspaceOverlayTrigger } from "./workspace/workspace-overlay"
import { previewFileLink, type OpenFile } from "./file-links"
import { waitsBehindActive, type Session, type Message, type NewConversation } from "./conversations/conversation-state"
import { ProductCredentialRequest } from "./messages/product-credentials"
import { QuestionChoices } from "./messages/question-choices"
import { AutomationApprovalDetails } from "./messages/automation-approval"
import { BrowserLoginCard, type BrowserLoginMetadata, type LoginOutcome } from "./messages/browser-login"
import { DotFollowing, DotWelcome, usePersonalDot } from "./messages/personal-dot"
import type { DotView } from "./generated/api"

const ComputerPanel = React.lazy(() => import("./workspace/computer").then(module => ({ default: module.ComputerPanel })))
const SettingsPage = React.lazy(() => import("./settings/settings").then(module => ({ default: module.SettingsPage })))
const BotsPage = React.lazy(() => import("./bots/bots").then(module => ({ default: module.BotsPage })))
const ProductHistory = React.lazy(() => import("./history/product-history").then(module => ({ default: module.ProductHistory })))
const ProductHistoryPrefix = React.lazy(() => import("./history/product-history").then(module => ({ default: module.ProductHistoryPrefix })))

type WorkspaceRequest = { sessionId: string; sequence: number; tab: "computer" | "pull-request" | "side-chat"; url?: string; child?: { id: string; title: string } }

type Connection = ConnectionView
function metadataText(value: { [key: string]: unknown } | undefined, key: string): string | undefined {
  const item = value?.[key]
  return typeof item === "string" ? item : undefined
}
function browserLoginMetadata(value: { [key: string]: unknown } | undefined): BrowserLoginMetadata | undefined {
  return value && { kind: metadataText(value, "kind"), site: metadataText(value, "site"), reason: metadataText(value, "reason"), workspace_id: metadataText(value, "workspace_id") }
}

const settingsDestinations = [
  { page: "general", label: "General" },
  { page: "skills", label: "Skills" }, { page: "automations", label: "Automations" }, { page: "memory", label: "Memory" },
  { page: "connections", label: "Connections" }, { page: "secrets", label: "Secrets" },
  { page: "personal-slack", label: "Personal Slack", productOnly: true },
  { page: "users", label: "Users", adminOnly: true }, { page: "performance", label: "Performance", adminOnly: true },
  { page: "usage", label: "Spend & usage", adminOnly: true },
]
function currentRoute() {
  const hash = location.hash.slice(1)
  if (hash === "tasks") return ""
  if (hash === "spend") return "settings/usage"
  if (settingsDestinations.some(item => item.page === hash)) return `settings/${hash}`
  return hash.startsWith("run=") || hash.startsWith("settings/") || hash.startsWith("bots/") ? hash : decodeRoute(hash)
}
function decodeRoute(value: string) { try { return decodeURIComponent(value) } catch { return value } }
const searchSessions: PaletteSearchAdapter = async (query, { signal, limit }) => {
  const { data } = query
    ? await searchHistory({ query: { source: "all", limit, q: query }, signal })
    : await listHistorySessions({ query: { source: "all", limit }, signal })
  return { sessions: data.sessions, has_more: data.has_more, notice: data.notice ?? undefined }
}
function openSessionReference(session: SessionReference) {
  location.hash = sessionReferenceHash(session)
}

function Choice({ value, onChange, options, label }: { value: string; onChange: (value: string) => void; options: { value: string; label: string }[]; label: string }) {
  return <Select value={value} onValueChange={onChange}>
    <SelectTrigger aria-label={label}><SelectValue /></SelectTrigger>
    <SelectContent>{options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
  </Select>
}

function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState("")
  const [selected, setSelected] = useState(currentRoute)
  const [startPrivate, setStartPrivate] = useState(false)
  const [workspaceRequest, setWorkspaceRequest] = useState<WorkspaceRequest | null>(null)
  const [prStates, setPrStates] = useState<Record<string, PullRequestStatus[]>>({})
  const [prRefresh, setPrRefresh] = useState(0)
  const [mobileNav, setMobileNav] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [sidebarHidden, setSidebarHidden] = useState(false)
  const [sidebarReset, setSidebarReset] = useState(0)
  const [currentSession, setCurrentSession] = useState<Session | null>(null)
  const [initialConversation, setInitialConversation] = useState<{ scope: string; value: NewConversation } | null>(null)
  const [routeRevision, setRouteRevision] = useState(0)
  const [continued, setContinued] = useState<{ scope: string; original: string; id: string } | null>(null)
  const continuedNow = useRef(continued)
  continuedNow.current = continued
  const [nativeRoute, setNativeRoute] = useState<{ key: string; ready?: boolean; error?: string; view?: View } | null>(null)
  const lastConversation = useRef("")
  const botsOpen = selected === "bots" || selected.startsWith("bots/")
  const settingsOpen = selected === "settings" || selected.startsWith("settings/")
    || botsOpen && selected.split("/")[1] !== "templates" && Boolean(selected.split("/")[2]) && selected.split("/")[2] !== "chat"
  const historical = selected.startsWith("run=")
  const scopeKey = `${me?.user.id}:${me?.user.role}:${me?.user.individual}:${me?.csrf}`
  const personalDot = usePersonalDot(me, scopeKey, selected, setError)
  const sessionUpdates = useSessionUpdates(scopeKey)
  const {
    sessions, folders, connections, view: listView, state: inventoryState, error: refreshError,
    refresh, loadMore, changeView, optimisticSession, dismissError: dismissRefreshError,
  } = useSessionInventory(me, sessionUpdates)
  const routeScope = `${scopeKey}:${routeRevision}`, routeKey = `${routeScope}:${selected}`
  const originalId = historical ? decodeRoute(selected.slice(4)) : ""
  const acceptedStart = (initialConversation?.scope === scopeKey && initialConversation.value.session.id === selected)
    || currentSession?.id === selected
  const nativeSelected = !selected || settingsOpen || botsOpen ? "" : historical
    ? continued?.scope === routeScope && continued.original === originalId ? continued.id : ""
    : me?.product_mode !== "existing" || acceptedStart || (nativeRoute?.key === routeKey && nativeRoute.ready) ? selected : ""
  const routeError = nativeRoute?.key === routeKey ? nativeRoute.error : undefined
  useEffect(() => {
    if (!me || me.product_mode !== "existing" || !selected || settingsOpen || botsOpen || historical) return
    const controller = new AbortController(), key = routeKey
    // A native UUID can itself be an alias. Only the authenticated read adapter
    // may supply that mapping; ordinary session reads still enforce native ACLs.
    void getSession({ path: { session_id: selected }, query: { resolve: true, include_activity: false, include_messages: true }, signal: controller.signal }).then(({ data: value }) => {
      const session = value.reference
      if (controller.signal.aborted || currentRoute() !== selected) return
      if (!session || session.id !== selected || session.source !== "native") throw new Error("The session reference changed. Reopen the conversation.")
      if (session.source_session_id) {
        const reference = continuationReference(session, session.source_session_id)
        if (!reference) throw new Error("The saved continuation reference is invalid.")
        const original = session.source_session_id
        setContinued({ scope: routeScope, original, id: reference.id })
        history.replaceState(null, "", `#run=${original}`)
        setSelected(`run=${original}`)
      } else setNativeRoute({ key, ready: true, view: value })
    }).catch(reason => {
      if (!controller.signal.aborted && currentRoute() === selected) {
        setCurrentSession(null); setInitialConversation(null); setContinued(null)
        setNativeRoute({ key, error: reason instanceof Error ? reason.message : "The conversation could not be authorized." })
      }
    })
    return () => controller.abort()
  }, [me?.product_mode, selected, settingsOpen, historical, routeKey, routeScope])
  function openHistorySession(reference: SessionReference) {
    if (reference.source !== "native") { openSessionReference(reference); return }
    if (!historical || currentRoute() !== selected) return
    const authorized = continuationReference(reference, originalId)
    if (!authorized) { setError("The saved continuation reference is invalid. Refresh this history."); return }
    setContinued({ scope: routeScope, original: originalId, id: authorized.id })
    void refresh()
  }
  useEffect(() => { if (selected && !settingsOpen) lastConversation.current = selected }, [selected, settingsOpen])
  useEffect(() => {
    getMe().then(({ data: value }) => { setCsrf(value.csrf); setMe(value) }).catch(() => {}).finally(() => setReady(true))
    const signedOut = () => { lastConversation.current = ""; setCsrf(""); setMe(null); setWorkspaceRequest(null); setPrStates({}); setCurrentSession(null); setInitialConversation(null); setPaletteOpen(false); setContinued(null); setNativeRoute(null); setRouteRevision(value => value + 1) }
    const accessChanged = () => {
      const requestCsrf = csrfToken()
      setPrStates({}); setPrRefresh(value => value + 1); setCurrentSession(null); setInitialConversation(null); setPaletteOpen(false)
      setContinued(null); setNativeRoute(null); setRouteRevision(value => value + 1)
      void getMe().then(({ data: value }) => { if (csrfToken() === requestCsrf) { setCsrf(value.csrf); setMe(value) } }, () => {})
    }
    const navigate = () => {
      const id = currentRoute()
      const alias = continuedNow.current
      if (alias && (id === alias.id || id === `run=${alias.original}`)) {
        // Revisiting the same logical conversation through its native alias
        // must not discard an in-progress composer or its panel tabs.
        history.replaceState(null, "", `#run=${alias.original}`)
        setSelected(`run=${alias.original}`); setMobileNav(false)
        return
      }
      if (id && id !== "settings" && !id.startsWith("settings/")) lastConversation.current = id
      setSelected(id); setMobileNav(false); setCurrentSession(null)
      if (id) setStartPrivate(false)
      setContinued(null); setNativeRoute(null)
      setWorkspaceRequest(request => request?.sessionId === id ? request : null)
    }
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || document.querySelector('[data-slot="dialog-content"][data-state="open"]')) return
      if (!(event.metaKey || event.ctrlKey)) return
      if (event.shiftKey && event.key.toLowerCase() === "o") { event.preventDefault(); location.hash = "" }
    }
    window.addEventListener("moyai:signed-out", signedOut)
    window.addEventListener("moyai:access-changed", accessChanged)
    window.addEventListener("hashchange", navigate)
    window.addEventListener("keydown", shortcut)
    return () => { window.removeEventListener("moyai:access-changed", accessChanged); window.removeEventListener("moyai:signed-out", signedOut); window.removeEventListener("hashchange", navigate); window.removeEventListener("keydown", shortcut) }
  }, [])
  const prSessionIds = [...new Set([...sessions.filter(row => !row.deleted && !sessionIsReadOnly(row)).map(row => row.id), ...(nativeSelected ? [nativeSelected] : []),
    ...(botsOpen && currentSession ? [currentSession.id] : [])])].sort().join(",")
  const connectionVersion = JSON.stringify(connections.map(item => [item.id, item.enabled, item.shared, item.revision]))
  useEffect(() => {
    setPrStates({})
    if (!me || !prSessionIds) return
    return pollVisible(async signal => {
        const ids = prSessionIds.split(",")
        const batches = await Promise.all(Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) =>
          listPullRequestStatuses({ body: { session_ids: ids.slice(index * 100, (index + 1) * 100) }, signal }).then(({ data }) => data),
        ))
        const states: Record<string, PullRequestStatus[]> = Object.assign({}, ...batches)
        if (!signal.aborted) setPrStates(states)
    }, () => 20000, () => setPrStates({}))
  }, [me?.user.id, prSessionIds, connectionVersion, prRefresh])

  if (!ready) return <div className="center muted" role="status">Opening Moyai…</div>
  if (!me) return <Login onLogin={value => { setCsrf(value.csrf); setMe(value); setError(""); dismissRefreshError() }} />
  const newSession = () => { setStartPrivate(false); location.hash = ""; setMobileNav(false); setWorkspaceRequest(null); setSidebarReset(value => value + 1) }
  const navigateSettings = (page: string) => { if (selected && !settingsOpen) lastConversation.current = selected; location.hash = `settings/${page}` }
  const toggleSidebar = () => { if (matchMedia("(max-width: 600px)").matches) setMobileNav(value => !value); else setSidebarHidden(value => !value) }
  return <PanelRatioProvider key={JSON.stringify([me.product_mode || "standalone", me.user.id])} scope={me.product_mode || "standalone"} userId={me.user.id}><SessionActionsProvider key={scopeKey} productMode={me.product_mode} userId={me.user.id} folders={folders} refresh={refresh} updates={sessionUpdates} optimisticSession={optimisticSession} onNewSession={newSession} onDeleted={id => { if (nativeSelected === id) newSession() }} onOpenComputer={sessionId => {
    setWorkspaceRequest(previous => ({ sessionId, sequence: (previous?.sequence ?? 0) + 1, tab: "computer" }))
    location.hash = sessionId; setMobileNav(false)
  }}><div className={`app ${settingsOpen ? "settings-open" : ""} ${sidebarHidden ? "sidebar-collapsed" : ""}`}>
    {!settingsOpen && <aside id="session-sidebar" className={`sidebar ${mobileNav ? "open" : ""}`}>
      <SidebarResizeHandle key={`${scopeKey}:${selected}:${sidebarReset}`} enabled={!sidebarHidden} />
      <div className="sidebar-brand-row"><MoyaiBrand /><Button variant="ghost" size="icon-sm" className="rail-palette-trigger" aria-label="Search sessions & commands" title="Search sessions & commands (⌘K)" aria-haspopup="dialog" aria-controls={COMMAND_PALETTE_ID} onClick={() => setPaletteOpen(true)}><Search size={15} /></Button><SidebarToggle collapsed={sidebarHidden} onToggle={toggleSidebar} /></div>
      <Button variant="secondary" className="new-chat" onClick={newSession}><Plus />New session<span className="key-hint">⌘⇧O</span></Button>
      <nav className="rail-destinations" aria-label="Workspace tools">
        {me.user.individual !== false && <Button variant="ghost" className="rail-button" aria-current={botsOpen ? "page" : undefined} onClick={() => { location.hash = "bots"; setMobileNav(false) }}><Users />Bots</Button>}
        <Button variant="ghost" className="rail-button" onClick={() => navigateSettings("skills")}><FileText />Skills</Button>
        <Button variant="ghost" className="rail-button" onClick={() => navigateSettings("automations")}><Clock />Automations</Button>
        {me.user.individual !== false && <Button variant="ghost" className="rail-button" aria-current={personalDot.dot?.session_id === nativeSelected ? "page" : undefined} disabled={personalDot.opening} onClick={() => void personalDot.open()}><MessageSquare />{personalDot.opening ? "Opening Dot…" : "Your Dot"}</Button>}
        <Button variant="ghost" className="rail-button" onClick={() => navigateSettings("connections")}><Link2 />Connections</Button>
      </nav>
      <SessionSidebar key={me.user.id} sessions={sessions.map(row => ({ ...sessionUpdates.apply(row), pull_requests: sessionIsReadOnly(row) ? [] : prStates[row.id] ?? [] }))} folders={folders} selected={nativeSelected || selected} userId={me.user.id} view={listView}
        hasMore={inventoryState.hasMore} loading={inventoryState.loading} notice={inventoryState.notice} onLoadMore={loadMore}
        onViewChange={changeView}
        onOpenSideChat={row => {
          const host = nativeSelected && nativeSelected !== row.id ? nativeSelected : row.parent_session_id
          if (!host) return
          setWorkspaceRequest(previous => ({ sessionId: host, tab: "side-chat", child: { id: row.id, title: row.title }, sequence: (previous?.sequence ?? 0) + 1 }))
          if (nativeSelected !== host) location.hash = host
          setMobileNav(false)
        }}
        onOpenPullRequest={(sessionId, url) => { setWorkspaceRequest(previous => ({ sessionId, url, tab: "pull-request", sequence: (previous?.sequence ?? 0) + 1 })); location.hash = sessionId; setMobileNav(false) }} />
      <div className="account"><span>{me.user.name}</span><AppearanceToggle /><Button variant="ghost" size="icon" aria-label="Settings" onClick={() => navigateSettings("overview")}><Settings /></Button><Button variant="ghost" size="icon" aria-label="Sign out" onClick={async () => {
        try { const { data: result } = await logout(); window.dispatchEvent(new Event("moyai:signed-out")); if (result.logout_url) navigateAuth(result.logout_url, true) }
        catch (reason) { setError(String(reason)) }
      }}><LogOut /></Button></div>
    </aside>}
    <main className="main">
      {!settingsOpen && <Button className="mobile-menu" variant="outline" size="icon" aria-label="Toggle conversations" onClick={() => setMobileNav(!mobileNav)}>{mobileNav ? <X /> : <Menu />}</Button>}
      {(error || refreshError) && <div className="error global-error" role="alert">{error || refreshError}<Button variant="ghost" onClick={() => error ? setError("") : dismissRefreshError()}>Dismiss</Button></div>}
      {botsOpen
        ? <React.Suspense fallback={<div className="center muted">Opening bots…</div>}><BotsPage key={routeScope} route={selected} userId={me.user.id}
          renderConversation={id => <Conversation key={`${routeScope}:${id}`} id={id} me={me} connections={connections} connectionVersion={connectionVersion}
            refreshList={refresh} workspaceRequest={workspaceRequest?.sessionId === id ? workspaceRequest : null}
            pullRequests={prStates[id] ?? []} onPRUpdated={() => setPrRefresh(value => value + 1)} authorityKey={routeScope} onSession={setCurrentSession} />} /></React.Suspense>
        : settingsOpen
        ? <React.Suspense fallback={<div className="center muted">Opening settings…</div>}><SettingsPage onStartPrivateChat={() => { newSession(); setStartPrivate(true) }} user={me.user} productMode={me.product_mode} page={selected.split("/")[1] || "overview"} onNavigate={page => { location.hash = `settings/${page}` }} onBack={() => { location.hash = lastConversation.current }} sidebarCollapsed={sidebarHidden} onToggleSidebar={toggleSidebar} onPreferences={preferences => setMe(current => current?.user.id === me.user.id && current.csrf === me.csrf ? { ...current, preferences } : current)} /></React.Suspense>
        : historical && !nativeSelected
        ? <React.Suspense fallback={<div className="center muted">Opening saved history…</div>}><ProductHistory key={`${routeScope}:${selected}`} sessionId={originalId} scopeKey={routeScope} onOpenSession={openHistorySession} onStartNewNative={newSession} /></React.Suspense>
        : nativeSelected
        ? <Conversation key={`${scopeKey}:${nativeSelected}`} id={nativeSelected} me={me} connections={connections} connectionVersion={connectionVersion} refreshList={refresh} workspaceRequest={workspaceRequest?.sessionId === nativeSelected ? workspaceRequest : null} pullRequests={prStates[nativeSelected] ?? []} onPRUpdated={() => setPrRefresh(value => value + 1)}
          originalSessionId={originalId || undefined} authorityKey={routeScope}
          dot={personalDot.dot?.session_id === nativeSelected ? personalDot.dot : undefined}
          resolved={nativeRoute?.key === routeKey ? nativeRoute.view : undefined}
          initial={initialConversation?.scope === scopeKey && initialConversation.value.session.id === nativeSelected ? initialConversation.value : undefined}
          onSession={session => { setCurrentSession(session); setInitialConversation(previous => previous?.value.session.id === (session?.id ?? nativeSelected) ? null : previous) }} />
        : selected
        ? <div className="center" role={routeError ? "alert" : "status"}>{routeError || "Opening conversation…"}{routeError && <Button variant="outline" onClick={() => setRouteRevision(value => value + 1)}>Retry</Button>}</div>
        : <Home initiallyPrivate={startPrivate} preferences={me.preferences} models={me.models} defaultModel={me.default_model} individual={me.user.individual !== false} productMode={me.product_mode} connectionVersion={connectionVersion} onCreated={refresh}
          recentSessions={listView === "active" ? sessions.map(row => sessionUpdates.apply(row))
            .filter(row => sessionCreatedByMe(row, me.user.id) && !row.parent_session_id && !row.archived && !row.deleted)
            .sort((a, b) => (Date.parse(b.updated_at ?? "") || 0) - (Date.parse(a.updated_at ?? "") || 0)).slice(0, 5)
            .map(row => ({ key: sessionKey(row), title: row.title, href: `#${sessionReferenceHash(row)}` })) : []}
          recentLoading={!inventoryState.loaded && inventoryState.loading} onSearchSessions={() => setPaletteOpen(true)}
          onStarted={value => { setInitialConversation({ scope: scopeKey, value }); setSelected(value.session.id); location.hash = value.session.id }} />}
    </main>
    <AppCommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} scopeKey={`${scopeKey}:${selected}`} role={me.user.role} productMode={me.product_mode}
      current={currentSession?.id === nativeSelected ? { ...currentSession, url: originalId ? `/#run=${originalId}` : currentSession.url } : sessions.find(row => !sessionIsReadOnly(row) && row.id === nativeSelected)}
      historicalId={historical && !nativeSelected ? originalId : undefined} onNewSession={newSession} onToggleSidebar={toggleSidebar} onOpenSettings={navigateSettings} onError={setError} />
  </div></SessionActionsProvider></PanelRatioProvider>
}

function AppCommandPalette({ current, historicalId, productMode, ...props }: {
  current?: Session; historicalId?: string; productMode?: Me["product_mode"]; open: boolean; onOpenChange: (open: boolean) => void; scopeKey: string; role: string
  onNewSession: () => void; onToggleSidebar: () => void; onOpenSettings: (page: string) => void; onError: (error: string) => void
}) {
  const actions = useSessionActions()
  const session: PaletteCurrentSession | undefined = current && current.surface !== "bot" ? {
    ...actions.optimisticSession(current), source: "native", capabilities: { read: true, rename: current.can_manage ?? current.owner_id === actions.userId, pin: true, move: true },
  } : historicalId ? { id: historicalId, title: "Saved session", source: "legacy", read_only: true } : undefined
  return <CommandPalette {...props} scopeLabel="Your accessible sessions" currentSession={session} busy={actions.busy} search={searchSessions}
    destinations={settingsDestinations.filter(item => !item.productOnly || productMode === "existing")} onOpenSession={openSessionReference}
    onNewFolder={() => actions.openEditor({ action: "folder-create" })}
    onCopySessionLink={async row => { await navigator.clipboard.writeText(`${location.origin}${appPath("/")}#${sessionReferenceHash(row)}`) }}
    onRenameSession={() => { if (current) actions.openEditor({ action: "rename", session: current }) }}
    onMoveSession={() => { if (current) actions.openEditor({ action: "move", session: current }) }}
    onSetPinned={async (_row, pinned) => { if (current) await actions.edit(current, { pinned }, pinned ? "Session pinned." : "Session unpinned.") }} />
}

function navigateAuth(value: string, sameOrigin = false) {
  const url = new URL(value, location.origin)
  if (url.username || url.password || (sameOrigin ? url.origin !== location.origin : url.protocol !== "https:" && url.origin !== location.origin)) throw new Error("The sign-in destination is invalid.")
  location.assign(url.href)
}
function Login({ onLogin }: { onLogin: (me: Me) => void }) {
  const [config, setConfig] = useState<AuthConfig | null>(null)
  const [error, setError] = useState(new URLSearchParams(location.search).get("signin") === "link_required"
    ? "This email already has a Moyai account. Sign in with your existing method, then open Settings → Sign-in to link another provider." : "")
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void getAuthConfig({ signal: controller.signal }).then(({ data: value }) => { if (!controller.signal.aborted) setConfig(value) }, reason => { if (!controller.signal.aborted) setError(String(reason)) })
    return () => controller.abort()
  }, [retry])
  return <main className="center"><section className="login" aria-labelledby="login-title">
    <h1 id="login-title">Welcome to Moyai</h1><p className="muted">Sign in to your workspace.</p>
    {!config && !error && <p role="status">Loading sign-in options…</p>}
    {config?.google_enabled && <Button variant="outline" disabled={busy} onClick={async () => {
      setBusy(true); setError("")
      try { const { data: result } = await startGoogleSignIn({ body: { return_to: "/" } }); navigateAuth(result.url) }
      catch (reason) { setError(String(reason)); setBusy(false) }
    }}>Continue with Google</Button>}
    {config?.okta_enabled && <Button variant="outline" disabled={busy} onClick={async () => {
      setBusy(true); setError("")
      try { const { data: result } = await startOktaSignIn({ body: { return_to: "/" } }); navigateAuth(result.url) }
      catch (reason) { setError(String(reason)); setBusy(false) }
    }}>Continue with Okta</Button>}
    {config?.password_enabled && <form className="login-password" onSubmit={async event => {
      event.preventDefault(); setBusy(true); setError("")
      const form = new FormData(event.currentTarget)
      try {
        const { data: result } = await loginWithPassword({ body: {
          ...(form.has("username") ? { username: String(form.get("username")) } : {}),
          password: String(form.get("password") ?? ""),
        } })
        if (result.csrf) setCsrf(result.csrf)
        onLogin((await getMe()).data)
      } catch (reason) { setError(String(reason)) } finally { setBusy(false) }
    }}>
      {config.mode === "standalone" && <label>Username<Input name="username" autoComplete="username" required autoFocus disabled={busy} /></label>}
      <label>{config.mode === "existing" ? "Workspace password" : "Password"}<Input name="password" type="password" autoComplete="current-password" required autoFocus={config.mode === "existing" && !config.google_enabled && !config.okta_enabled} disabled={busy} /></label>
      <Button type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
    </form>}
    {config?.access_enabled && <><p>Your organization uses Cloudflare Access. Continue through your organization’s sign-in to open Moyai.</p><Button onClick={() => location.reload()}>Continue to workspace</Button></>}
    {config && !config.password_enabled && !config.google_enabled && !config.okta_enabled && !config.access_enabled && <p>No sign-in method is enabled. Contact your workspace administrator.</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {!config && error && <Button variant="outline" onClick={() => setRetry(value => value + 1)}>Retry sign-in options</Button>}
  </section></main>
}

function Conversation({ id, me, connections, connectionVersion, refreshList, workspaceRequest, pullRequests, onPRUpdated, sideMode = false, visible = true, onTitle, onSession, onOpenFile, onOpenAction, initial, resolved, originalSessionId, authorityKey, dot }: { id: string; me: Me; connections: Connection[]; connectionVersion: string; refreshList: () => Promise<void>; workspaceRequest: WorkspaceRequest | null; pullRequests: PullRequestStatus[]; onPRUpdated: () => void; sideMode?: boolean; visible?: boolean; onTitle?: (title: string) => void; onSession?: (session: Session | null) => void; onOpenFile?: OpenFile; onOpenAction?: (action: ActionSelection) => void; initial?: NewConversation; resolved?: View; originalSessionId?: string; authorityKey?: string; dot?: DotView }) {
  const [panelState, dispatchPanel] = useReducer((state: typeof emptyPanelState, action: PanelAction | { type: "reset" }) => action.type === "reset" ? emptyPanelState : panelReducer(state, action), emptyPanelState)
  const sessionActions = useSessionActions()
  const sessionUpdates = sessionActions.updates
  const auxiliaryPanel = panelState.visible && visible
    ? panelState.tabs.find(tab => tab.id === panelState.activeId)?.kind : undefined
  const conversation = useConversationLifecycle({ id, visible, initial, resolved, sessionUpdates, auxiliaryPanel,
    onRead: next => {
      if (!next) { clearComposer(); onSession?.(null); return }
      // Initialize only once: polling and late read receipts cannot replace a draft's choices.
      if (!composerInitialized.current) {
        setModel(next.session.model)
        const latest = next.turns[0]
        setSelectedAccounts((latest?.is_self ?? latest?.actor_id === me.user.id) ? latest.connections ?? [] : [])
        composerInitialized.current = true
      }
      setSendingNow(previous => {
        const pending = [...previous].filter(id => next.turns.some(turn => turn.id === id && turn.status === "queued" && turn.mode !== "asap"))
        return pending.length === previous.size ? previous : new Set(pending)
      })
      onSession?.(next.session)
    },
  })
  const { view, messages, historyState, plan, activity, liveText, reconnecting, panelLoading, panelError, loadError,
    refresh: load, refreshAfterAction: reloadAfterAction } = conversation
  const isBot = view?.session.surface === "bot"
  const botConversation = view?.bot
  const bot = botConversation?.bot
  const sendBlocked = Boolean(isBot && !botConversation?.can_send)
  const [traceBusy, setTraceBusy] = useState(false)
  const [traceError, setTraceError] = useState("")
  const [draft, setDraft] = useState("")
  const [answeredRequest, setAnsweredRequest] = useState<string | null>(null)
  const [swarmSpace, setSwarmSpace] = useState<boolean | null>(null)
  const [goalMode, setGoalMode] = useState(false)
  const [goalEditorOpen, setGoalEditorOpen] = useState(false)
  const [composerFocus, setComposerFocus] = useState(0)
  const [model, setModel] = useState(view?.session.model ?? me.default_model)
  const [selectedAccounts, setSelectedAccounts] = useState<string[]>(() => {
    const latest = view?.turns[0]
    return (latest?.is_self ?? latest?.actor_id === me.user.id) ? latest.connections ?? [] : []
  })
  const [accountRevision, setAccountRevision] = useState(0)
  const [accountNotice, setAccountNotice] = useState("")
  const [accountCatalog, setAccountCatalog] = useState<{ scope: string; rows: Connection[]; loading: boolean; error: string }>({ scope: "", rows: [], loading: false, error: "" })
  const mode = me.preferences?.delivery_mode ?? "when_idle"
  const [skippedAccountScope, setSkippedAccountScope] = useState("")
  const [error, setError] = useState("")
  const pictures = useAttachments(setError)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [sending, setSending] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const announcedDelegation = useRef("")
  const automaticWorkspace = useRef(false)
  const changeWorkspaceOpen = useCallback((open: boolean) => {
    if (open) automaticWorkspace.current = false
    setWorkspaceOpen(open)
  }, [])
  const openedBrowserLogin = useRef("")
  const panelReturnFocus = useRef<HTMLElement | null>(null)
  const exportTrace = useCallback(() => {
    setTraceBusy(true)
    setTraceError("")
    void downloadDebugTrace(id).catch(error => setTraceError(String(error))).finally(() => setTraceBusy(false))
  }, [id])
  const titleCallback = useRef(onTitle)
  titleCallback.current = onTitle
  const [editing, setEditing] = useState<Message | null>(null)
  const [sendingNow, setSendingNow] = useState<Set<string>>(() => new Set())
  const fileDrop = useFileDrop(pictures.add, setError, busy || sendBlocked || Boolean(editing) || !visible)
  const [editText, setEditText] = useState("")
  const composerInput = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const followingWork = useRef(true)
  const followWork = useCallback(() => {
    if (followingWork.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight
  }, [])
  const workspaceElement = useRef<HTMLDivElement>(null), chatId = useId()
  const lastRequest = useRef<{ payload: string; key: string } | null>(null)
  const lastGoalRequest = useRef<{ payload: string; key: string } | null>(null)
  const goalSending = useRef(false)
  const composerInitialized = useRef(Boolean(view))
  function clearComposer() {
    setGoalMode(false); setGoalEditorOpen(false); lastGoalRequest.current = null; setBusy(false)
    composerInitialized.current = false
    lastRequest.current = null
    submitting.current = false; setSending(false)
    setDraft(""); setAnsweredRequest(null); setEditing(null); setEditText(""); pictures.clear(); setSendingNow(new Set()); setModel(me.default_model); setSelectedAccounts([]); setWorkspaceOpen(false)
    setError(""); setBusy(false)
    setAccountCatalog({ scope: "", rows: [], loading: false, error: "" }); setAccountNotice(""); setSkippedAccountScope("")
    dispatchPanel({ type: "reset" })
    openedBrowserLogin.current = ""
    panelReturnFocus.current = null
  }
  async function runConversationAction(action: () => Promise<unknown>, onAccepted?: () => void) {
    const current = conversation.checkpoint()
    try {
      await action()
      if (!current()) return
      onAccepted?.()
      await reloadAfterAction()
    } catch (reason) {
      if (current()) setError(String(reason))
    }
  }
  const accountScope = view ? `${id}:${view.session.visibility}:${view.session.surface}:${connectionVersion}:${accountRevision}` : ""
  const effectiveConnections = accountCatalog.scope === accountScope ? accountCatalog.rows.filter(row => row.enabled && (view?.session.visibility === "private" || row.shared)) : []
  const preferredAccounts = me.preferences?.connection_ids ?? selectedAccounts
  const skipAccounts = skippedAccountScope === accountScope
  const sendAccounts = skipAccounts ? [] : preferredAccounts.filter(id => effectiveConnections.some(row => row.id === id))
  const accountBlocked = !isBot && !skipAccounts && (Boolean(accountNotice) || preferredAccounts.length > 0 && (accountCatalog.scope !== accountScope || accountCatalog.loading || Boolean(accountCatalog.error)))
  useEffect(() => {
    if (!view || !visible || isBot) return
    const controller = new AbortController(), scope = accountScope
    setAccountCatalog({ scope, rows: [], loading: true, error: "" })
    void listConnections({ query: { session_id: id }, signal: controller.signal }).then(({ data: rows }) => {
      if (!controller.signal.aborted) setAccountCatalog({ scope, rows, loading: false, error: "" })
    }, reason => { if (!controller.signal.aborted) setAccountCatalog({ scope, rows: [], loading: false, error: String(reason) }) })
    return () => controller.abort()
  }, [accountScope, visible, isBot])
  useEffect(() => {
    if (isBot || me.preferences?.connection_ids != null || accountCatalog.scope !== accountScope || accountCatalog.loading || accountCatalog.error) return
    const available = new Set(accountCatalog.rows.filter(row => row.enabled).map(row => row.id))
    const retained = selectedAccounts.filter(account => available.has(account))
    if (retained.length !== selectedAccounts.length) {
      setSelectedAccounts(retained)
      setAccountNotice("Some connections are no longer available for this chat.")
    }
  }, [accountScope, accountCatalog, selectedAccounts, me.preferences?.connection_ids, isBot])
  useEffect(() => {
    if (!workspaceRequest || sideMode) return
    setWorkspaceOpen(false)
    if (workspaceRequest.tab === "computer") dispatchPanel({ type: "open", tab: { id: "computer", kind: "computer", title: "Computer" } })
    else if (workspaceRequest.tab === "side-chat" && workspaceRequest.child) dispatchPanel({ type: "open", tab: {
      id: `side-chat:${workspaceRequest.child.id}`, kind: "side-chat",
      sessionId: workspaceRequest.child.id, title: workspaceRequest.child.title,
    } })
    else if (workspaceRequest.url) dispatchPanel({ type: "open", tab: { id: `pr:${workspaceRequest.url.toLowerCase()}`, kind: "pull-request", title: reviewLabels(workspaceRequest.url).name, url: workspaceRequest.url } })
  }, [workspaceRequest, sideMode])
  useLayoutEffect(() => {
    if (visible && !workspaceElement.current?.contains(document.activeElement)) heading.current?.focus()
  }, [Boolean(view), visible])
  const displayedTitle = botConversation?.role === "coordinator" ? bot?.name : view ? sessionUpdates.apply(view.session).title : undefined
  useEffect(() => {
    if (!sideMode) document.title = `${displayedTitle ?? "Conversation"} · Moyai`
    else if (displayedTitle) titleCallback.current?.(displayedTitle)
  }, [displayedTitle, sideMode])
  useEffect(() => {
    const element = transcript.current
    if (element) { followingWork.current = true; element.scrollTop = element.scrollHeight }
  }, [messages.length, sendingNow])
  const active = view?.turns.find(turn => turn.id === view.session.active_turn)
  const work = useWorkProgress(
    id, `${authorityKey}:${connectionVersion}:${id}:${me.user.id}`,
    active, visible && !swarmSpace,
    () => conversation.invalidate(),
  )
  const activeProgress = active ? work.entries[active.id] : undefined
  const hasWorkingSubagent = !activeProgress?.error && activeProgress?.data?.subagents?.some(agent =>
    ["queued", "starting", "running", "saving", "stopping"].includes(agent.status))
  useEffect(() => {
    if (sideMode || !visible || swarmSpace || !active || !activeSession(active.status) || !hasWorkingSubagent) return
    const identity = `${authorityKey}:${connectionVersion}:${id}:${active.id}`
    if (announcedDelegation.current === identity) return
    announcedDelegation.current = identity
    if (!workspaceOpen) {
      automaticWorkspace.current = true
      setWorkspaceOpen(true)
    }
  }, [sideMode, visible, swarmSpace, active?.id, active?.status, hasWorkingSubagent, authorityKey, connectionVersion, id, workspaceOpen])
  const requestAnswered = Boolean(active && answeredRequest === active.id)
  const browserLoginIds = view?.pending?.calls.filter(call => call.tool_name === "request_browser_login")
    .map(call => call.tool_call_id).join(",") ?? ""
  const browserLogin = view?.pending?.calls.find(call => call.tool_name === "request_browser_login")
  const loginMetadata = browserLogin ? browserLoginMetadata(view?.pending?.metadata[browserLogin.tool_call_id]) : undefined
  const canResolveInput = Boolean(active && (view?.can_answer ?? active.actor_id === me.user.id))
  useEffect(() => {
    if (sideMode || !visible || !browserLoginIds || !canResolveInput || requestAnswered) return
    const identity = `${id}:${active?.id}:${browserLoginIds}`
    if (openedBrowserLogin.current === identity) return
    openedBrowserLogin.current = identity
    setWorkspaceOpen(false)
    dispatchPanel({ type: "open", tab: { id: "computer", kind: "computer", title: "Computer" } })
    const frame = requestAnimationFrame(() =>
      transcript.current?.querySelector(".browser-login-request")?.scrollIntoView({ block: "end" }))
    return () => cancelAnimationFrame(frame)
  }, [id, active?.id, browserLoginIds, canResolveInput, visible, requestAnswered, sideMode])
  const answeringQuestion = Boolean(view?.session.status === "waiting" && view.can_reply_with_text && active && !requestAnswered && pictures.files.length === 0)
  useEffect(() => {
    followWork()
  }, [liveText, followWork])

  async function applyGoal(command: string, onSaved?: (goal: Goal) => void): Promise<void> {
    if (isBot) throw new Error("Bot goals are not available in this conversation.")
    if (goalSending.current || submitting.current || busy) throw new Error("Wait for the current submission to finish, then retry.")
    const startingGoal = goalCommandAction(command) === "set"
    if (startingGoal && (pictures.uploading || pictures.hasErrors)) {
      throw new Error("Finish uploading or retry the attached files before starting a goal.")
    }
    if (startingGoal && accountBlocked) throw new Error("Resolve the connection error before starting a goal.")
    const auth = csrfToken(), current = conversation.checkpoint()
    const body = { prompt: command, ...(startingGoal ? {
      model, connections: [...sendAccounts].sort(), attachments: pictures.readyFiles.map(file => file.id),
    } : {}) }
    const payload = JSON.stringify([id, auth, body])
    if (lastGoalRequest.current?.payload !== payload) lastGoalRequest.current = { payload, key: crypto.randomUUID() }
    const attempt = lastGoalRequest.current
    goalSending.current = true; setBusy(true); setError("")
    try {
      const { data: result } = await createSessionMessage({ path: { session_id: id }, body: { ...body, request_key: attempt.key } })
      if (lastGoalRequest.current === attempt) lastGoalRequest.current = null
      if (!current()) return
      const started = conversation.acceptGoal(result, startingGoal ? { prompt: command, attachments: pictures.readyFiles } : undefined)
      if ("goal" in result && result.goal) onSaved?.(result.goal)
      if (started) { setDraft(""); setGoalMode(false); pictures.clear() }
      if (goalCommandAction(command) === "clear") { dispatchPanel({ type: "close", id: "goal" }); setGoalEditorOpen(false) }
      // The mutation is acknowledged. Refresh errors must not retry that mutation.
      await reloadAfterAction("Your goal was updated, but the conversation could not be refreshed.")
      if (current()) await refreshList().catch(reason => { if (current()) conversation.reportRefreshError(`Your goal was updated, but the conversation list could not be refreshed: ${String(reason)}`) })
    } finally {
      goalSending.current = false
      if (current()) setBusy(false)
    }
  }

  async function send(promptOverride?: string) {
    if (submitting.current || goalSending.current || sendBlocked) return
    const input = promptOverride ?? (editing ? editText : draft)
    const prompt = !editing && goalMode && input.trim() ? `/goal --budget none ${input}` : input
    const auth = csrfToken(), current = conversation.checkpoint()
    if (!isBot && !editing && prompt.trim() === "/goal") {
      setGoalMode(true); setDraft(""); setComposerFocus(value => value + 1); return
    }
    if (!isBot && !editing && prompt.trim() === "/goal edit") {
      if (view?.goal) { openGoal(); setDraft("") }
      else setError("There is no goal to edit. Select /goal to start one.")
      return
    }
    if (!editing && goalMode && !input.trim()) return
    if (!isBot && !editing && goalCommandAction(prompt)) {
      try { await applyGoal(prompt); if (current()) setDraft("") }
      catch (reason) { if (current()) setError(String(reason)) }
      return
    }
    if (editing) {
      if (busy || !prompt.trim()) return
      setBusy(true); setError("")
      try {
        await updateQueuedTurn({ path: { turn_id: editing.turn_id }, body: { prompt } })
        if (!current()) return
        setEditing(null); await reloadAfterAction()
      } catch (error) {
        if (current()) setError(String(error))
      } finally {
        if (current()) setBusy(false)
      }
      return
    }
    if ((!prompt.trim() && !pictures.files.length) || busy || pictures.uploading || pictures.hasErrors || accountBlocked) return
    submitting.current = true
    setBusy(true); setSending(true); setError("")
    const attachments = pictures.readyFiles
    const body = {
      prompt, attachments: attachments.map(file => file.id),
      ...(!isBot ? {
        model: answeringQuestion ? active?.model ?? model : model, mode,
        connections: answeringQuestion ? active?.connections ?? sendAccounts : sendAccounts,
        ...(answeringQuestion ? { reply_to: active?.id } : {}),
      } : {}),
    }
    const serialized = JSON.stringify([id, auth, body])
    if (lastRequest.current?.payload !== serialized) lastRequest.current = { payload: serialized, key: crypto.randomUUID() }
    try {
      const { data: turn } = bot
        ? await createBotSessionMessage({ path: { bot_id: bot.id, session_id: id }, body: { ...body, request_key: lastRequest.current.key } })
        : await createSessionMessage({ path: { session_id: id }, body: { ...body, request_key: lastRequest.current.key } })
      if (!current()) return
      conversation.acceptMessage(turn, prompt, attachments, body.reply_to)
      if (body.reply_to) setAnsweredRequest(body.reply_to)
      setDraft(""); pictures.clear(); lastRequest.current = null
      // Admission releases the composer. Reads never turn an accepted send into a retry.
      void reloadAfterAction(body.reply_to
        ? "Your response was sent, but the conversation could not be refreshed."
        : "Your message was sent, but the conversation could not be refreshed.")
      // App.refresh reports inventory failures in its independent global notice.
      void refreshList()
    } catch (e) {
      if (current()) setError(String(e))
    } finally {
      if (current()) { submitting.current = false; setBusy(false); setSending(false) }
    }
  }
  async function sendNow(turnId: string) {
    if (busy) return
    const current = conversation.checkpoint()
    setBusy(true); setError("")
    setSendingNow(previous => new Set(previous).add(turnId))
    try {
      const { data: turn } = await steerQueuedTurn({ path: { turn_id: turnId } })
      if (!current()) return
      conversation.acceptSteering(turn)
      await reloadAfterAction()
    } catch (reason) {
      if (!current()) return
      setSendingNow(previous => { const next = new Set(previous); next.delete(turnId); return next })
      setError(String(reason))
    } finally {
      if (current()) setBusy(false)
    }
  }
  if (!view) return <div className="center" role={loadError || error ? "alert" : "status"}>{loadError || error || "Opening conversation…"}</div>
  const session = sessionUpdates.apply(originalSessionId ? { ...view.session, url: `/#run=${originalSessionId}` } : view.session)
  const savedAssistant = messages.some(message => message.role === "assistant" && message.turn_id === liveText.turnId)
  const finalText = liveFinalAnswer(liveText)
  const liveMessage: Message | null = !savedAssistant && finalText ? {
    id: -2, turn_id: liveText.turnId, role: "assistant", author_id: null, content: finalText,
  } : null
  const displayedActivity = mergeActivity(activity, liveText.activity)
  const queued = messages.filter(message => (message.is_self ?? message.author_id === me.user.id) && view.turns.some(turn =>
    turn.id === message.turn_id && waitsBehindActive(turn, active, sendingNow.has(turn.id))))
  const visibleMessages = orderedWorkMessages((liveMessage ? [...messages, liveMessage] : messages).filter(message =>
    (message.role !== "system" || message.source === "delegation") && !queued.some(item => item.id === message.id)), view.turns)
  const segments = workSegments(visibleMessages.filter(message => message !== liveMessage), view.turns)
  // Missing inputs in an unfinished history are not evidence of continuations.
  const unanchored = unanchoredWorkSegments(visibleMessages,
    historyState.complete ? view.turns : view.turns.filter(turn => turn.id === active?.id))
  const currentTool = active ? currentWorkTool(work.entries[active.id]) : undefined
  const starting = !active && view.turns.some(turn => turn.status === "queued")
  const displayStatus = starting || active?.status === "starting" ? "starting" : session.status
  function openTab(tab: WorkspaceTab) { setWorkspaceOpen(false); dispatchPanel({ type: "open", tab }) }
  function openAction(action: ActionSelection) {
    if (sideMode && onOpenAction) { onOpenAction(action); return }
    openTab({ id: "action", kind: "action", title: "Action", action })
  }
  const selectedTab = panelState.visible ? panelState.tabs.find(tab => tab.id === panelState.activeId) : undefined
  function openOutput(resource: OutputResource, sourceSessionId = id) {
    openTab({
      id: `output:${sourceSessionId}:${resource.kind}:${resource.id ?? resource.url}`,
      kind: "output", title: resource.name, resource, sessionId: sourceSessionId,
    })
  }
  function addTab(kind: AddTabKind) {
    const titles = { "side-chat": "Side chat", computer: "Computer", files: "Files", activity: "Activity", plan: "Plan" }
    openTab({ id: kind === "side-chat" ? `side-chat:new:${crypto.randomUUID()}` : kind, kind, title: titles[kind] })
  }
  // Questions remain in the conversation where they can be answered.
  const space = Boolean(session.swarm_id && !sideMode && (swarmSpace ?? session.swarm_id === id)
    && !view.pending && !view.credential_requests?.length)
  function renderProgress(segment: WorkSegment) {
    return <TurnProgress
              key={`${authorityKey}:${connectionVersion}:${segment.id}`} segment={segment} visible={visible && !space}
              entry={work.entries[segment.turn.id]} request={work.load}
              live={liveText.turnId === segment.turn.id ? liveText : undefined}
              onContentChange={followWork}
              selectedAction={selectedTab?.kind === "action" ? selectedTab.action : undefined}
              canOpenChildChat={isBot || (segment.turn.is_self ?? segment.turn.actor_id === me.user.id)}
              onAction={(tool, agent) => openAction({ sessionId: id, turnId: segment.turn.id, toolId: tool.id, agentId: agent?.id, name: toolLabel(tool.name) })}
              onSubagent={agent => openTab(agent.session_id ? {
                id: `side-chat:${agent.session_id}`, kind: "side-chat", title: agent.name, sessionId: agent.session_id,
              } : {
                id: `subagent:${agent.id}`, kind: "subagent", title: agent.name, runId: agent.id,
                name: agent.name, status: agent.status, avatar: agent.avatar,
              })}
            />
  }
  function openGoal() {
    if (sideMode) setGoalEditorOpen(true)
    else {
      panelReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      openTab({ id: "goal", kind: "goal", title: "Edit goal" })
    }
  }
  const chat = <SkillMarkdownProvider messages={visibleMessages}><section className={`chat file-drop-zone${space ? " swarm-space-mode" : ""}`} id={chatId} {...fileDrop.handlers}>
      <div className="chat-layout"><div className="chat-content">
        {!space && <SpaceBackdrop variant="chat" />}
        {fileDrop.dragging && <FileDropOverlay />}
        {dot && <DotFollowing key={`${authorityKey}:${connectionVersion}:${id}`}
          hasDraft={Boolean(draft.trim())} onDraft={text => { setDraft(text); setComposerFocus(value => value + 1) }} />}
        {sideMode && view.goal && <Dialog open={goalEditorOpen} onOpenChange={setGoalEditorOpen}><DialogContent className="goal-side-dialog">
          <DialogHeader><DialogTitle>Edit goal</DialogTitle><DialogDescription>Review the objective and its budget.</DialogDescription></DialogHeader>
          <GoalEditor goal={view.goal} canControl={view.goal.owner_id === me.user.id} busy={busy} onSubmit={applyGoal} />
        </DialogContent></Dialog>}
        {session.swarm_id && <SwarmPanel key={id} sessionId={id} visible={visible} onChanged={load}
          space={space} onSpaceChange={sideMode ? undefined : setSwarmSpace} />}
        {originalSessionId && !space && <React.Suspense fallback={<div className="muted" role="status">Opening earlier history…</div>}>
          <ProductHistoryPrefix sessionId={originalSessionId} scopeKey={`${authorityKey}:${connectionVersion}`} active={visible} onOpenSession={openSessionReference} />
        </React.Suspense>}
        <div className="transcript" ref={transcript} hidden={space}
          onScroll={event => {
            const element = event.currentTarget
            followingWork.current = element.scrollHeight - element.scrollTop - element.clientHeight < 180
          }}
          onClickCapture={event => previewFileLink(event, id, sideMode ? onOpenFile : openOutput)}>
          {historyState.complete && !messages.length && (dot
            ? <DotWelcome dot={dot} hasDraft={Boolean(draft.trim())} onDraft={text => { setDraft(text); setComposerFocus(value => value + 1) }} />
            : bot ? <div className="empty-chat"><h2>Talk to {bot.name}</h2><p className="muted">{bot.description || "Give this bot a task or ask a question."}</p><p className="muted">This conversation and the bot’s memory are available to everyone with permission to use it.</p></div>
            : <div className="empty-chat"><h2>Start with a task or a question.</h2><p className="muted">Your work and saved outputs stay with this conversation.</p></div>)}
          {visibleMessages.map(message => {
            const turn = view.turns.find(item => item.id === message.turn_id)
            const segment = segments.get(message.id)
            return <React.Fragment key={message.id}>{unanchored.get(message.id)?.map(renderProgress)}<article className={`message ${message.role}${message === liveMessage ? " live-message" : ""}`}
              data-turn-id={message.turn_id}>
              <div className="message-author">{message.source === "slack" && <img src={slackLogo} width={14} height={14} alt="Slack" />}
                {message.source === "delegation" ? "Parent agent" : message.role === "assistant" ? bot?.name ?? "Moyai" : (message.is_self ?? message.author_id === me.user.id) ? (message.author_name ? `${message.author_name} · You` : "You") : message.author_name || "Unknown sender"}
                {message.source_timestamp && <time className="message-source-time" dateTime={new Date(Number(message.source_timestamp) * 1000).toISOString()} title={new Date(Number(message.source_timestamp) * 1000).toLocaleString()}>{new Date(Number(message.source_timestamp) * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>}
                {message.source_url && <a className="message-source-link" href={message.source_url} target="_blank" rel="noreferrer" aria-label="Open message in Slack" title="Open message in Slack"><ExternalLink size={12} /></a>}
                {message.role === "user" && turn && waitsBehindActive(turn, active, sendingNow.has(turn.id)) && <span className="status">Queued</span>}
                {message.role === "user" && turn?.status === "stopped" && <span>Stopped</span>}
              </div>
              <div className={message.role === "user" ? "user-bubble" : undefined}>
                {message.content && <div className="message-content">{message.role === "assistant" ? <SkillMarkdown>{message.content}</SkillMarkdown> : message.source === "slack" ? <SlackMessage content={message.content} mentions={message.slack_mentions} /> : <SkillMessage content={message.content} />}</div>}
                <AttachmentPreviews files={message.attachments ?? []} />
                {message.deleted && <p>Deleted in Slack.{message.edited_after_start ? " Work that already started may continue." : ""}</p>}
                {message.edited && <p>Edited in {message.edited_in === "web" ? "Moyai" : "Slack"}.{message.edited_after_start ? " This task received the original text. Send a follow-up to change the work." : ""}</p>}
                {message.attachments_changed && <p>Attachments changed in Slack. This task keeps the original files; send a follow-up to use the updated files.</p>}
                {message.legacy_review_required && <p>Open this older message in Slack to review its files and text.</p>}
                {message.attachment_status?.filter(file => file.error || file.preview_error).map((file, index) => <p role="status" key={file.file_id ?? index}>{file.name || "Slack attachment"}: {file.error ? "File unavailable. Open the message in Slack to retry or share it again." : "Preview unavailable. The original file is attached."}</p>)}
              </div>
              {message.role === "user" && message.sent_as_goal && <GoalMessageLabel />}
            </article>{segment && renderProgress(segment)}</React.Fragment>
          })}
          {unanchored.get(null)?.map(renderProgress)}
          {!historyState.complete && <p className="muted" role="status">{historyState.loading ? "Loading conversation history…" : "Conversation history is incomplete."}</p>}
          {starting && <div className="working live-action" role="status"><span className="running-dot" /><span>Starting…</span></div>}
          {active && ["starting", "running", "saving"].includes(active.status) && <div className="working live-action" role="status"><span className="running-dot" /><span>{active.status === "saving" ? "Saving the response…" : active.status === "starting" ? "Starting…" : reconnecting ? "Reconnecting to live progress…" : currentTool ? `${toolLabel(currentTool.name)}…` : "Working…"}</span>{!sideMode && <Button type="button" variant="ghost" size="sm" onClick={() => addTab("activity")}>Activity</Button>}</div>}
          {view.pending && active && (view.can_answer ?? (active.is_self ?? active.actor_id === me.user.id)) && <>
            {view.question_deadline && <p className="notice">Optional question. If unanswered, Moyai will continue using its judgment after {new Date(view.question_deadline).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}.</p>}
            <PendingRequests key={active.id} pending={view.pending} turnId={active.id} sessionId={id} submitted={requestAnswered} onAccepted={() => setAnsweredRequest(active.id)} onDone={load} onOpenComputer={() => sideMode ? sessionActions.openComputer(id) : addTab("computer")} />
          </>}
          {session.status === "waiting" && !view.can_answer && !view.pending && <p className="notice">Waiting for the original requester’s response. New messages will be queued.</p>}
          {view.credential_requests?.map(request => <div className="pending" key={request.request_id}><p>This task needs organization access.</p><ProductCredentialRequest requestId={request.request_id} onResolved={load} /></div>)}
          {view.turns[0]?.error && <FailureBanner key={`${id}:${view.turns[0].id}`}
            sessionId={id} turn={view.turns[0]} canInspect={view.turns[0].is_self ?? view.turns[0].actor_id === me.user.id}
            onDenied={() => conversation.invalidate()} />}
          {session.save_warning && <p className="notice" role="status">{session.save_warning}</p>}
        </div>
        <form className="composer-wrap" onSubmit={e => { e.preventDefault(); void send() }}>
          {sending && <p className="composer-hint" role="status">Sending…</p>}
          {isBot && <p className="composer-hint" role="status">{sendBlocked
            ? bot?.state === "paused" ? "This bot is paused. Resume it in Bot settings to send a message."
              : bot?.state === "archived" ? "This bot is archived. Its conversation remains available to people with access."
              : "This session no longer accepts messages. Open the bot’s current chat to follow up."
            : botConversation?.role === "child" ? "Replies continue this managed session using the bot’s granted accounts and memory."
              : "Uses this bot’s granted accounts and memory. New messages wait for its current task."}
            {sendBlocked && bot && <a href={`#bots/${bot.id}/chat`}>Open bot chat</a>}
          </p>}
          {session.surface === "slack" && <p className="composer-hint slack-conversation-hint"><img src={slackLogo} width={14} height={14} alt="Slack" /> Messages and replies appear in the linked Slack conversation.</p>}
          {[
            { key: "action", message: error, clear: () => setError("") },
            { key: "session", message: loadError, clear: () => conversation.dismissError("session") },
            { key: "history", message: historyState.error, clear: () => conversation.dismissError("history") },
          ].filter(notice => notice.message).map(notice => <div className="error" role="alert" key={notice.key}>{notice.message}
            {notice.key === "history" && <Button type="button" size="sm" variant="ghost" disabled={historyState.loading} onClick={() => void reloadAfterAction()}>Retry history</Button>}
            <Button type="button" size="sm" variant="ghost" onClick={notice.clear}>Dismiss</Button>
          </div>)}
          {answeringQuestion && <p className="question-reply-hint">Your reply will answer the pending question.</p>}
          {requestAnswered && <p className="question-reply-hint">Your answer was sent. You can send a follow-up.</p>}
          {session.status === "waiting" && view.can_answer && !answeringQuestion && !requestAnswered && <p className="notice">Resolve the requests above to continue. New messages will be queued.</p>}
          {queued.length > 0 && <div className="queued-messages" aria-label="Queued messages">{queued.map(message => <div className="queued-message" key={message.id}>
            <span><small>Queued after the current task</small><span>{message.content ? message.source === "slack" ? <SlackMessage content={message.content} mentions={message.slack_mentions} /> : <SkillMessage content={message.content} /> : "File message"}</span></span>
            {!isBot && <><Button type="button" size="sm" variant="ghost" disabled={busy || Boolean(editing)} onClick={() => void sendNow(message.turn_id)}>Send now</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(message); setEditText(message.content); requestAnimationFrame(() => composerInput.current?.focus()) }}>Edit</Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Cancel queued message" disabled={busy} onClick={() => void runConversationAction(
              () => cancelQueuedTurn({ path: { turn_id: message.turn_id } }),
              () => { if (editing?.id === message.id) setEditing(null) },
            )}><X size={14} /></Button></>}
          </div>)}</div>}
          {editing && <div className="editing-message" role="status"><span>Editing queued message · attachments are kept</span><Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel edit</Button></div>}
          {!isBot && view.goal && <GoalPanel goal={view.goal} canControl={view.goal.owner_id === me.user.id} busy={busy}
            onCommand={command => {
              const current = conversation.checkpoint()
              void applyGoal(command).catch(reason => { if (current()) setError(String(reason)) })
            }} onEdit={openGoal} />}
          <div className="composer">
            <div className="composer-entry">
              <AttachmentPreviews files={editing ? editing.attachments ?? [] : pictures.files} remove={editing || busy ? undefined : pictures.remove} retry={editing || busy ? undefined : pictures.retry} draft />
              <SkillComposer ref={composerInput} focusRequest={composerFocus} suggestions={!isBot} onGoalSelect={editing || isBot ? undefined : () => { setGoalMode(true); setDraft("") }} value={editing ? editText : draft} onChange={editing ? setEditText : setDraft} onSend={prompt => void send(prompt)} shared={session.visibility !== "private"} sessionId={id} disabled={busy || sendBlocked} placeholder={goalMode && !editing ? view.goal ? "Describe a goal to replace the current one…" : "Describe a goal to keep pursuing…" : answeringQuestion ? "Type your answer to the pending question…" : bot ? `Message ${bot.name}…` : "Ask Moyai to help with your work…"} onPaste={editing || sendBlocked ? undefined : pictures.paste} />
              <div className="send-actions">
                <Button type="submit" size={editing ? "sm" : "icon"} aria-label={editing ? "Save queued message" : answeringQuestion ? "Answer question" : "Send message"} disabled={(editing ? !editText.trim() : !draft.trim() && (goalMode || !pictures.files.length)) || busy || sendBlocked || (!editing && (pictures.uploading || pictures.hasErrors || accountBlocked))}>{editing ? <><Check className="composer-save-icon" /><span className="composer-optional-label">Save message</span></> : <Send size={16} />}</Button>
              </div>
            </div>
            <div className="composer-actions">
              <AttachButton add={pictures.add} disabled={Boolean(editing) || busy || sendBlocked} compact />
              {!editing && goalMode && <GoalChip disabled={busy} replacing={Boolean(view.goal)} onRemove={() => { setGoalMode(false); setComposerFocus(value => value + 1) }} />}
              {(session.active_turn || view.goal?.status === "active") && <Button type="button" variant="outline" aria-label="Stop task" onClick={() => void runConversationAction(() => stopSession({ path: { session_id: id } }))}><Square size={13} /><span className="composer-optional-label">Stop</span></Button>}
              {!isBot && <Choice value={model} onChange={setModel} label="Model" options={me.models.map(item => ({ value: item, label: item }))} />}
            </div>
          </div>
          {!isBot && accountNotice && !skipAccounts && <p className="notice" role="status">{accountNotice}<Button type="button" variant="ghost" size="sm" onClick={() => setAccountNotice("")}>Continue</Button><a href="#settings/general">Preferences</a></p>}
          {session.surface === "slack" && view.slack_delivery && <div className="composer-hint" role="status">
            {view.slack_delivery.rejected > 0 ? <><span>{view.slack_delivery.rejected_files > 0 && <>Slack could not upload {view.slack_delivery.rejected_files} file(s). {view.slack_delivery.file_error_codes.length > 0 && <>Reason: {view.slack_delivery.file_error_codes.join(", ")}. </>}</>}{view.slack_delivery.rejected > view.slack_delivery.rejected_files && <>Slack could not deliver {view.slack_delivery.rejected - view.slack_delivery.rejected_files} message(s). </>}{view.slack_delivery.file_error_codes.includes("missing_scope") && <>Check file upload permissions for the Slack connection in Settings. </>}</span>{session.can_manage && <Button variant="ghost" size="sm" onClick={async () => { try { await retrySlackDelivery({ path: { session_id: id } }); await load() } catch (reason) { setError(String(reason)) } }}>Retry delivery</Button>}</>
              : view.slack_delivery.sending > 0 ? "Confirming Slack delivery. Your message will not be sent twice."
              : view.slack_delivery.pending > 0 ? "Waiting to deliver to Slack…" : null}
          </div>}
          {accountBlocked && !accountNotice && !accountCatalog.error && <p className="composer-hint" role="status">Loading connections…</p>}
          {accountBlocked && accountCatalog.error && <p className="error" role="alert">{accountCatalog.error}<Button type="button" variant="outline" size="sm" onClick={() => setAccountRevision(value => value + 1)}>Retry connections</Button><Button type="button" variant="ghost" size="sm" onClick={() => { setSkippedAccountScope(accountScope); setAccountNotice("") }}>Continue without connections</Button></p>}
          {pictures.uploading && <p className="composer-hint" role="status">Uploading files…</p>}
        </form>
      </div>
      {!sideMode && <WorkspaceOverlayContent
        onFocusCapture={() => { automaticWorkspace.current = false }}
        onOpenAutoFocus={event => { if (automaticWorkspace.current) event.preventDefault() }}
        onCloseAutoFocus={event => { if (automaticWorkspace.current) event.preventDefault() }}>
        <WorkspaceOverview id={id} pullRequests={pullRequests} onUpdated={onPRUpdated}
          onPullRequest={(url, title) => openTab({ id: `pr:${url.toLowerCase()}`, kind: "pull-request", url, title })}
          onSubagent={agent => {
            if (agent.session_id) { window.location.hash = agent.session_id; return }
            openTab({ id: `subagent:${agent.id}`, kind: "subagent", title: agent.name, runId: agent.id, name: agent.name, status: agent.status, avatar: agent.avatar })
          }}
          onSubagentSideChat={agent => {
            if (agent.session_id) openTab({ id: `side-chat:${agent.session_id}`, kind: "side-chat", sessionId: agent.session_id, title: agent.name })
          }}
          onOutput={openOutput} />
      </WorkspaceOverlayContent>}
      </div>
      </section></SkillMarkdownProvider>
  if (sideMode) return <div className="conversation side-conversation">
    <header className="side-chat-heading"><h2 ref={heading} tabIndex={-1} title={session.title}>{session.title}</h2><a href={`#${id}`} title="Open as main conversation" aria-label="Open side chat as main conversation"><ExternalLink size={15} /></a></header>
    {chat}
  </div>
  return <div className="conversation">
    <WorkspaceResourceProvider id={id} visible={visible} expanded={workspaceOpen}>
    <WorkspaceOverlay open={workspaceOpen} onOpenChange={changeWorkspaceOpen} panelVisible={panelState.visible} panelExpanded={panelState.visible && panelState.expanded}>
    <div ref={workspaceElement} className={`workspace ${panelState.visible ? "with-panel" : "panel-closed"} ${panelState.visible && panelState.expanded ? "panel-expanded" : ""}`}>
      <header className={`topbar${traceError ? " has-trace-error" : ""}`}>
        <div className="session-heading"><h1 ref={heading} tabIndex={-1} title={displayedTitle} aria-label={displayedTitle}>
          {isBot ? displayedTitle : <SessionTitle session={session} />}
        </h1>
          <span className={`status ${displayStatus}`}>{displayStatus === "waiting" ? "Needs input" : displayStatus}</span>
          {bot ? <span className="privacy-icon" title="Only people with permission to use this bot can read its chat." aria-label={bot.shared ? "Shared bot" : "Private bot"}>{bot.shared ? <Users size={13} /> : <LockKeyhole size={13} />}</span>
            : <span className="privacy-icon" title={session.surface === "slack" ? "Replies are delivered to Slack" : session.visibility === "private" ? "Private conversation" : "Shared conversation"} aria-label={session.surface === "slack" ? "Slack conversation" : `${session.visibility} conversation`}>{session.visibility === "private" ? <LockKeyhole size={13} /> : <Users size={13} />}</span>}
        </div>
        <div className="header-controls">
          {bot && <Button asChild variant="ghost" size="icon-sm"><a href={`#bots/${bot.id}/work`} aria-label="Bot work" title="Bot work"><ListTodo size={16} /></a></Button>}
          {bot && <><Button asChild variant="ghost" size="icon-sm"><a href={`#bots/${bot.id}/inbox`} aria-label="Needs you" title="Needs you"><Inbox size={16} /></a></Button>
            <Button asChild variant="ghost" size="icon-sm"><a href={`#bots/${bot.id}/general`} aria-label="Bot settings" title="Bot settings"><Settings size={16} /></a></Button></>}
          <Button type="button" variant="ghost" size="icon-sm" className="header-debug-trace" disabled={traceBusy} aria-busy={traceBusy} title={traceBusy ? "Preparing debug trace…" : "Download this session's debug trace (ATIF JSON)"} aria-label="Debug trace" onClick={exportTrace}><Bug size={14} /></Button>
          {session.parent_session_id && <Button asChild variant="ghost" size="sm"><a href={`#${session.parent_session_id}`}>Parent chat</a></Button>}
          <Button variant={panelState.visible ? "secondary" : "ghost"} size="icon-sm" aria-label={panelState.visible ? "Hide side panel" : "Open side panel"} title={panelState.visible ? "Hide panel" : "Open panel"} onClick={() => dispatchPanel({ type: panelState.visible ? "hide" : "show" })}><PanelRight size={16} /></Button>
          <WorkspaceOverlayTrigger asChild><WorkspaceMenuKey open={workspaceOpen} sessionFailed={session.status === "failed"}
            aria-label={workspaceOpen ? "Close workspace" : "Open workspace"} /></WorkspaceOverlayTrigger>
          <Button className="header-new-session" type="button" variant="ghost" size="icon-sm" aria-label="New session" title="New session" onClick={sessionActions.newSession}><SquarePen size={16} /></Button>
          {!isBot && <SessionMenu session={session} header />}
        </div>
        {traceError && <p className="error header-debug-trace-error" role="alert">{traceError}</p>}
      </header>
      {chat}

      <PanelResizeHandle workspace={workspaceElement} enabled={panelState.visible && !panelState.expanded} chatId={chatId} />
      <PanelTabs state={panelState} dispatch={dispatchPanel} onAdd={addTab} returnFocus={panelReturnFocus}>{(tab, activeTab) => {
        if (tab.kind === "goal") return view.goal
          ? <GoalEditor goal={view.goal} canControl={view.goal.owner_id === me.user.id} busy={busy} onSubmit={applyGoal} />
          : <div className="panel-empty">This goal was cleared.</div>
        if (tab.kind === "action") return <ActionPanel
          key={JSON.stringify([authorityKey, connectionVersion, me.user.id, me.csrf, tab.action])}
          action={tab.action} active={activeTab} onDenied={() => conversation.invalidate()} />
        if (tab.kind === "pull-request") return <PullRequestPanel key={`${connectionVersion}:${session.visibility}:${session.surface}`} sessionId={id} url={tab.url} onBack={() => { dispatchPanel({ type: "hide" }); changeWorkspaceOpen(true) }} onUpdated={summary => { dispatchPanel({ type: "rename", id: tab.id, title: summary.title }); onPRUpdated() }} />
        if (tab.kind === "subagent") return <SubagentPanel sessionId={id} agent={{ id: tab.runId, name: tab.name, status: tab.status, avatar: tab.avatar }} active={activeTab} onOpenFile={openOutput} />
        if (tab.kind === "output") return <OutputPanel sessionId={tab.sessionId ?? id} resource={tab.resource} active={activeTab}
          onOpenFile={openOutput} onName={title => dispatchPanel({ type: "rename", id: tab.id, title })} />
        if (tab.kind === "files") return <FilesPanel sessionId={id} onOpen={openOutput} active={activeTab} />
        if (tab.kind === "computer") return <div className="browser-login-computer">
          {browserLoginIds && canResolveInput && !requestAnswered && <div className="browser-login-panel-hint" role="region" aria-label="Browser sign-in instructions">
            <strong>Sign in using Computer</strong>
            {loginMetadata?.site && <p>{loginMetadata.site}</p>}
            {loginMetadata?.reason && <p>{loginMetadata.reason}</p>}
            <p>Take control, complete sign-in, then release control. Return to the request to confirm or cancel.</p>
            <Button type="button" variant="outline" size="sm" onClick={() => {
              panelReturnFocus.current = transcript.current?.querySelector<HTMLButtonElement>(".browser-login-request button[aria-pressed]") ?? null
              dispatchPanel({ type: "hide" })
            }}>Back to sign-in request</Button>
          </div>}
          <React.Suspense fallback={<div className="panel-empty" role="status">Opening computer…</div>}><ComputerPanel id={id} hasWorkspace={Boolean(session.workspace)} active={activeTab} /></React.Suspense>
        </div>
        if (tab.kind === "activity") return <>
          <div className="activity-toolbar">
            <Button variant="outline" size="sm" disabled={traceBusy} onClick={exportTrace}><Download size={15} />{traceBusy ? "Preparing trace…" : "Get debug trace"}</Button>
          </div>
          {panelError && <p className="error" role="alert">{panelError}</p>}
          {!displayedActivity.length && <div className="panel-empty"><MessageSquare /><p>{panelLoading ? "Loading activity…" : session.status === "running" ? "Connecting to live activity…" : "Live steps appear here while Moyai works."}</p></div>}
          {displayedActivity.map((item, index) => <ActivityRow key={index} item={item} />)}
        </>
        if (tab.kind === "plan") return <>{panelError && <p className="error" role="alert">{panelError}</p>}{!plan.length && <div className="panel-empty"><Check /><p>{panelLoading ? "Loading plan…" : "Moyai’s task plan will appear here."}</p></div>}{plan.map(task => <div className="plan-row" key={task.id}><span className={`plan-mark ${task.status}`}>{task.status === "completed" ? "✓" : "○"}</span><div>{task.content}<small>{task.status.replaceAll("_", " ")}</small></div></div>)}</>
        if (tab.kind === "side-chat") return tab.sessionId
          ? <Conversation key={`${me.user.id}:${tab.sessionId}`} id={tab.sessionId} me={me} connections={connections} connectionVersion={connectionVersion} refreshList={refreshList} workspaceRequest={null} pullRequests={[]} onPRUpdated={onPRUpdated} sideMode visible={activeTab} onOpenFile={openOutput} onOpenAction={openAction} onTitle={title => dispatchPanel({ type: "rename", id: tab.id, title })} />
          : <SideChatPicker parentId={id} defaultModel={me.default_model} individual={me.user.individual !== false} onCreated={refreshList} onSelect={selected => dispatchPanel({ type: "replace", id: tab.id, tab: { id: `side-chat:${selected.id}`, kind: "side-chat", sessionId: selected.id, title: selected.title } })} />
        return null
      }}</PanelTabs>
    </div>
    </WorkspaceOverlay>
    </WorkspaceResourceProvider>
  </div>
}

function SideChatPicker({ parentId, defaultModel, individual, onCreated, onSelect }: { parentId: string; defaultModel: string; individual: boolean; onCreated: () => Promise<void>; onSelect: (session: Session) => void }) {
  const [sessions, setSessions] = useState<Session[]>([])
  const [query, setQuery] = useState("")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setError("")
    void listSessions({ signal: controller.signal }).then(({ data: rows }) => {
      if (!controller.signal.aborted) { setSessions(rows.filter(row => row.id !== parentId && !row.deleted)); setLoading(false) }
    }, reason => { if (!controller.signal.aborted) { setLoading(false); setError(String(reason)) } })
    return () => controller.abort()
  }, [parentId, revision])
  return <div className="side-chat-picker"><h2>Side chat</h2><p>Start a separate conversation, or open an existing one beside this session.</p>
    {!individual && <p className="muted">This shared sign-in creates shared sessions. Use an individual sign-in for private work.</p>}
    <Button className="side-chat-new" disabled={busy} onClick={async () => {
      setBusy(true); setError("")
      try {
        const { data: next } = await createSession({ body: { visibility: "shared", model: defaultModel } })
        if (alive.current) onSelect(next)
        // The session already exists; a sidebar refresh failure must not turn
        // a confirmed creation into an invitation to create it again.
        void onCreated().catch(() => {})
      } catch (reason) { if (alive.current) setError(String(reason)) }
      finally { if (alive.current) setBusy(false) }
    }}><Plus size={16} />{busy ? "Creating…" : "New side chat"}</Button>
    <label className="side-chat-search"><Search size={16} /><Input aria-label="Find a side chat" placeholder="Search conversations…" value={query} onChange={event => setQuery(event.target.value)} /></label>
    {error && <p className="error" role="alert">{error}<Button variant="ghost" size="sm" onClick={() => setRevision(value => value + 1)}>Retry</Button></p>}
    {loading && <p className="muted" role="status">Loading conversations…</p>}
    {sessions.filter(row => row.title.toLowerCase().includes(query.toLowerCase())).map(row => <Button key={row.id} className="side-chat-choice" variant="ghost" disabled={busy} onClick={() => onSelect(row)}><MessageSquare size={16} /><span>{row.title}<small>{row.visibility === "shared" ? "Shared conversation" : "Private conversation"}</small></span></Button>)}
    {!loading && !error && !sessions.some(row => row.title.toLowerCase().includes(query.toLowerCase())) && <p className="muted">No matching conversations.</p>}
  </div>
}

function ActivityRow({ item }: { item: ActivityEvent }) {
  return <details className="activity-row"><summary>{item.type === "tool_result" ? "Finished" : item.type === "tool_call" ? "Using" : "Updated"} {item.name?.replaceAll("_", " ")}</summary><pre>{item.type === "tool_result" ? item.content ?? "{}" : JSON.stringify((item.type === "tool_call" ? item.arguments : item.data) ?? {}, null, 2)}</pre></details>
}

function PendingRequests({ pending, turnId, sessionId, submitted, onAccepted, onDone, onOpenComputer }: { pending: Pending; turnId: string; sessionId: string; submitted: boolean; onAccepted: () => void; onDone: () => Promise<void>; onOpenComputer: () => void }) {
  const [values, setValues] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const [approvals, setApprovals] = useState<Record<string, boolean>>({})
  const [browserLogins, setBrowserLogins] = useState<Record<string, LoginOutcome>>({})
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const restoreFocus = useRef<HTMLElement | null>(null)
  const requestKey = useRef(crypto.randomUUID())
  const submitting = useRef(false)
  const disabled = busy || submitted
  useLayoutEffect(() => {
    if (busy || submitted || !restoreFocus.current) return
    const target = restoreFocus.current
    restoreFocus.current = null
    if (target.isConnected && document.activeElement === document.body) target.focus()
  }, [busy, submitted])
  const questions = pending.questions
  const credentials = pending.calls.filter(call => call.tool_name === "credentials_request")
  const logins = pending.calls.filter(call => call.tool_name === "request_browser_login")
  const unknown = pending.calls.some(call => !["ask_user_question", "credentials_request", "request_browser_login"].includes(call.tool_name))
  const isComplete = (nextValues: typeof values, nextCustom: typeof custom, nextLogins = browserLogins) => questions.every(({ id, questions }) => questions.every(question => {
    const key = `${id}:${question.header}`
    return Boolean(nextCustom[key]?.trim() || nextValues[key]?.length)
  })) && pending.approvals.every(call => typeof approvals[call.tool_call_id] === "boolean")
    && logins.every(call => Boolean(nextLogins[call.tool_call_id]))
  const requiresContinue = pending.approvals.length > 0 || credentials.length > 0 || logins.length > 1 || (logins.length > 0 && questions.length > 0)
  async function refreshSubmitted() {
    setBusy(true); setError("")
    try { await onDone() }
    catch { setError("Your response was sent, but the conversation could not be refreshed.") }
    finally { setBusy(false) }
  }
  async function submit(nextValues = values, nextCustom = custom, nextLogins = browserLogins) {
    if (submitting.current || submitted || unknown) return
    if (!isComplete(nextValues, nextCustom, nextLogins)) {
      setError(requiresContinue ? "Complete the remaining questions and approval requests before continuing." : "Answer the remaining questions before continuing.")
      return
    }
    submitting.current = true
    restoreFocus.current = document.activeElement instanceof HTMLElement && form.current?.contains(document.activeElement)
      ? document.activeElement : null
    setBusy(true); setError("")
    const answers = Object.fromEntries(questions.map(({ id, questions }) => [id, { answers: questions.map(question => {
      const key = `${id}:${question.header}`
      return { header: question.header, selected: nextCustom[key]?.trim() ? [] : nextValues[key] ?? [], custom_answer: nextCustom[key]?.trim() || null }
    }) }]))
    try { await createSessionAnswer({ path: { session_id: sessionId }, body: { turn_id: turnId, request_key: requestKey.current, approvals, answers, ...(logins.length ? { browser_logins: nextLogins } : {}) } }) }
    catch (e) {
      submitting.current = false
      setError(String(e)); setBusy(false)
      return
    }
    // Once accepted, only refresh the conversation; never reopen this answer.
    restoreFocus.current = null
    onAccepted()
    await refreshSubmitted()
  }
  return <>
    {credentials.map(call => {
      const requestId = metadataText(pending.metadata[call.tool_call_id], "request_id")
      return <div className="pending" key={call.tool_call_id}><h3>Secure access requested</h3><p>Provide access through the secure form to continue this task.</p>{requestId ? <ProductCredentialRequest requestId={requestId} onResolved={onDone} /> : <p role="alert">This request has no secure form reference. Refresh the session to check its current state.</p>}</div>
    })}
    {unknown && <p className="notice" role="status">This task is waiting for an input that this client cannot resolve.</p>}
    {(questions.length > 0 || pending.approvals.length > 0 || logins.length > 0) && <form ref={form} aria-busy={busy} className={questions.length ? "question-form" : "pending"} onSubmit={e => { e.preventDefault(); void submit() }}>
    {questions.length
      ? <div className="question-form-header"><MessageCircleQuestion size={14} aria-hidden="true" /><h3>{questions.reduce((count, item) => count + item.questions.length, 0) > 1 ? "Questions" : "Question"}</h3>{disabled && <span className="question-send-status" role="status">{submitted ? "Answer sent" : "Sending…"}</span>}</div>
      : logins.length === 0 && <h3>Your input is needed</h3>}
    {logins.map(call => <BrowserLoginCard key={call.tool_call_id} metadata={browserLoginMetadata(pending.metadata[call.tool_call_id])}
      outcome={browserLogins[call.tool_call_id]} disabled={disabled} onOpen={onOpenComputer}
      onAnswer={outcome => {
        if (submitting.current) return
        const next = { ...browserLogins, [call.tool_call_id]: outcome }
        setBrowserLogins(next)
        if (!requiresContinue && isComplete(values, custom, next)) void submit(values, custom, next)
      }} />)}
    {questions.map(({ id, questions }) => questions.map(question => {
      const key = `${id}:${question.header}`
      return <QuestionChoices key={key} question={question} selected={values[key] ?? []} customAnswer={custom[key] ?? ""} disabled={disabled}
        onSelect={selected => {
          if (submitting.current) return
          const nextValues = { ...values, [key]: selected }, nextCustom = { ...custom, [key]: "" }
          setValues(nextValues); setCustom(nextCustom)
          if (!question.multi_select && !requiresContinue && isComplete(nextValues, nextCustom)) void submit(nextValues, nextCustom)
        }}
        onCustomAnswer={value => {
          if (submitting.current) return
          setCustom(previous => ({ ...previous, [key]: value }))
          if (value.trim()) setValues(previous => ({ ...previous, [key]: [] }))
        }} />
    }))}
    {pending.approvals.map(call => <fieldset key={call.tool_call_id} className={questions.length ? "question-approval" : undefined}><legend>{call.automation_approval?.title ?? `Allow ${call.tool_name.replaceAll("_", " ")}?`}</legend><AutomationApprovalDetails call={call} /><div className="question-options">{[true, false].map(value => <Button key={String(value)} type="button" disabled={disabled} variant={approvals[call.tool_call_id] === value ? "secondary" : "outline"} onClick={() => setApprovals(previous => ({ ...previous, [call.tool_call_id]: value }))}>{value ? "Allow this action" : "Decline"}</Button>)}</div></fieldset>)}
    {credentials.length > 0 && <p>Resolve secure access above before continuing with these answers.</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {submitted && <div className={questions.length ? "question-form-actions" : undefined}><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void refreshSubmitted()}>Refresh conversation</Button></div>}
    {requiresContinue && <div className={questions.length ? "question-form-actions" : undefined}><Button type="submit" disabled={disabled || unknown || !isComplete(values, custom)}>{submitted ? "Submitted" : busy ? "Submitting…" : "Continue"}</Button></div>}
  </form>}
  </>
}

initializeAppearance()
createRoot(document.getElementById("root")!).render(<App />)
