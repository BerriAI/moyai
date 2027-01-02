import React from "react"
import { createRoot } from "react-dom/client"
import { BrowserRouter } from "react-router"
import { DESKTOP_SIGN_IN_PATH, FEEDBACK_EXPECTATIONS_MAX, feedbackCommand, gatewayUsageUrl, modelAvailableForHarness, resolveSessionPreference } from "@moyai/shared"
import type { AskedPerson, Approval, GatewaySettingsView, HarnessEntry, ReasoningEffort, Run, Session, SessionFolder, SessionEvent, SessionGoal, SessionProfile, SessionProfiles, Mention, PersonMention, SkillRef, TalkTurn } from "@moyai/shared"
import "@/theme.css"
import "./style.css"
import "./desktop.css"
import { initializeAppearance } from "./appearance"
import { GatewaySignIn, type AccountUpdate, type GatewayAccount } from "./components/GatewaySignIn"
import { SlackProfileLink, SlackSignIn } from "./components/SlackProfileLink"
import { SlackSessions, useSlackSessions, useSlackThread } from "./components/SlackThread"
import { SlackNames } from "./components/slackNames"
import { DesktopSignIn } from "./components/DesktopSignIn"
import { McpConsentPage } from "./components/McpConsent"
import { readMcpRequest } from "./mcpRequest"
import { Sidebar } from "./components/Sidebar"
import { botSession, personalSessions } from "./components/SessionHistory"
// The pages behind these stylesheets load on demand, but their styles stay in the first stylesheet, in the order they
// had when the pages were imported here. Other pages use some of their rules, and later stylesheets override them.
import "./components/effort-select.css"
import "./components/kanban.css"
import { resolveBoardRoute, type BoardScope } from "./components/kanbanState"
import { goalStateLabel, needsYou, type OrganizationAction } from "./components/SessionHistory"
import "./components/artifacts.css"
import "./components/artifact-library.css"
import "./components/automations.css"
import { KnowledgePanel } from "./components/KnowledgeSettings"
import "./components/integrations.css"
import { Customizations } from "./components/Customizations"
import { GatewayConnect } from "./components/CustomizationsGateway"
import "./components/skills.css"
import "./components/github-access.css"
import "./components/settings.css"
import { SessionOpening } from "./components/SessionOpening"
import { loadTranscript, preloadPromptInput, preloadTranscriptWhenIdle, SessionView } from "./components/SessionView"
import { usePluginPanels } from "./components/PluginPanel"
import type { IncognitoMode } from "./components/Incognito"
import { useComposerDrafts } from "./components/composerDraft"
import { activeOrQueuedRunId } from "./components/composerState"
import { createSessionTimeline, selectCompactionStartedAt } from "./components/sessionTimeline"
import { BotsHome } from "./components/BotsPanel"
import { OutcomeDetailPanel } from "./components/OutcomesPanel"
import { pacedFrames } from "./streamPacing"
import { ApiError, api, startBacklogTask, subscribeSessionEvents, subscribeSessions, type MessageFiles, type ModelItem, type SessionDefaults, type StreamState } from "./v2-api"
import {
  applySessionRevision, applySubmittedRun, coalesceSessionRefresh, initializeSessionChoice, interruptibleRunId, isTerminalRunEvent,
  openCreatedSession, openSessionTranscript, recordInterruptedRun, applySavedChange, fromSlack, keepSessionChoice, messageModel, refreshSessionSnapshot, rememberedSessionRow, SessionTranscriptCache, sessionStatusSettled,
  settleFinishedRun, settleSessionSnapshot, settleSessionStatus, type FinishedRunSettlement,
} from "./sessionTranscript"
import { afterPaint, SessionDetailPrefetch } from "./sessionTranscript"
import { sessionPress } from "./components/SessionHistory"
import { defaultRoute, routeTabId, useAppRoute, type AppRoute, type SettingsRoute, type SettingsSection } from "./routing"
import { NavTabView } from "./builtInTabs"
import { NotificationCount, unreadLabel, useNotifications } from "./components/useNotifications"
import { navTab } from "./navTab"
import { appRouteUrl, canManageWorkspaceApp, type ConnectionProvider, type WorkspaceApps } from "./appRoute"
import { usePageUsage } from "./pageUsage"
import { startTiming, timedSessionLoad, timing } from "./timing"
// Listed before any plugin loads, so the built-in sections keep their places in Settings.
import "./builtInSettingsSections"
import { EmptyState, PanelHeader, errorMessage } from "./components/ManagementUI"
import { parseSlackReturn, readSlackReturn } from "./sessionRoute"
import { desktop, readDesktopRequest, UnseenSessions, useDesktopApp } from "./desktop"
import { computeFollowUpRuns } from "./sessionQueue"
import { beginProfileApply, draftPreferenceCatalogStatus, draftSessionOptions, modelForHarness, modelLabel, profileAfterDraftCreation, resolveDraftChoice, retainEnabledDraftChoice, selectDraftDefaults, selectDraftHarness, sortModels, type AppliedProfile } from "./modelSelection"
import { harnessCatalogAllowsYolo, useScopedCatalog } from "./catalogRefresh"
import { useSpeech } from "./components/Speech"
import { useTalk } from "./components/Talk"
import { afterStartupList, holdSessionList, runStartupFetches } from "./startup"
import { followSessionList, keepPendingSessions, keepUnchanged, listRequestSettled, ownSessionIds, refreshRecentSessions, refreshSessionDetailAndList, refreshSessionRows, replaceSessionRows, sessionAlertMessage, sessionListBehind } from "./sessionAlerts"
import { ErrorBoundary } from "./components/ErrorBoundary"
import { AccountQueries } from "./queries"
import { installChunkReloadHandlers, isChunkLoadError, preloadChunk, reloadOnceOnChunkError, type ChunkReloadDeps } from "./chunkReload"
import { loadMarkdown, warmMarkdownIn } from "./components/LazyMarkdown"
import { lazyChunk } from "./lazyChunk"
import { installPressFeedback } from "./press"
import { composerCommand, composerCommandHelp, findHarness, type ComposerCommand } from "./composerCommands"
import { useLatestHandlers, withLatestHandlers } from "./latestHandlers"
import { keepSame } from "./sameData"
import { Menu } from "lucide-react"
import { closeMobileMenu, openMobileMenu, useMobileMenu, whenMobileMenuOpens } from "./mobileMenu"
import { usePhone } from "./phone"
import "./mobile.css"

/** The workspace apps this account may configure: every app for Admin, otherwise those its role grants. */
function workspaceAppsFor(role: GatewayAccount["role"] | undefined, permissions: GatewayAccount["permissions"]): WorkspaceApps {
  if (role === "admin") return true
  const apps = new Set<ConnectionProvider>()
  if (permissions?.includes("github.manage")) apps.add("github")
  if (permissions?.includes("slack.manage")) apps.add("slack")
  return apps
}

// Pages behind a tab load when the tab first opens, so a cold load of Home or a session does not carry them.
const KanbanBoard = lazyChunk(() => import("./components/KanbanBoard").then(module => module.KanbanBoard))
const noAsks: AskedPerson[] = []
const NotificationsPage = lazyChunk(() => import("./components/NotificationsPage").then(module => module.NotificationsPage))
const AutomationsPage = lazyChunk(() => import("./components/AutomationsPage").then(module => module.AutomationsPage))
// The library draws Markdown as soon as it opens, so it arrives with the renderer.
const ArtifactLibrary = lazyChunk(() => Promise.all([import("./components/ArtifactLibrary"), loadMarkdown()]).then(([module]) => module.ArtifactLibrary))
const SkillsPanel = lazyChunk(() => import("./components/Skills").then(module => module.SkillsPanel))
const AgentsPanel = lazyChunk(() => import("./components/AgentsPanel").then(module => module.AgentsPanel))
const ConnectorsPanel = lazyChunk(() => import("./components/ConnectorsPanel").then(module => module.ConnectorsPanel))
const Connections = lazyChunk(() => import("./components/Connections").then(module => module.Connections))
const Settings = lazyChunk(() => {
  // Connections is drawn inside Settings, so its chunk is requested alongside instead of after it.
  preloadChunk(Connections.load)
  return import("./components/Settings").then(module => module.default)
})
// App builds most handlers on every render, and any of its state changing renders it. These two hold the
// session list and the conversation, so they redraw only when data they are given changes.
const AppSidebar = withLatestHandlers(Sidebar)
const AppSessionView = withLatestHandlers(SessionView)
const noHarnesses: HarnessEntry[] = []
const noSpeech = {}
const emptyTimeline = createSessionTimeline().snapshot()
const NO_MODELS = "No models are available. Ask an admin to check the AI Gateway settings."
/** Whether the composer of a chat offers skills and connectors. Other chats send a chosen skill to a new one. */
const takesSkills = (session: Session) => !session.unpersonalized && (!session.botId || Boolean(session.botPersonalTools))
const initialDefaults = { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" }
const defaultBoardScope: BoardScope = { kind: "all" }

/* Reads the menu's state itself, so a tap on it renders this button and the menu, not the whole app. */
function MenuButton({ attention, unread }: { attention: boolean; /** Unread notifications, as the menu's Notifications line counts them. */ unread: number }) {
  const { open } = useMobileMenu()
  return <button type="button" aria-label={unreadLabel("Open menu", unread)} aria-expanded={open} onClick={() => openMobileMenu()}>
    <Menu size={20} aria-hidden />
    {attention && <span className="mobile-menu-dot" role="img" aria-label="A session needs you" />}
    <NotificationCount count={unread} />
  </button>
}

function App({ account, onAccountChange }: {
  account?: GatewayAccount; onAccountChange: AccountUpdate
}) {
  // Third-party panels the server lists join the session side panel. Read once for the app, not per session.
  // The session view follows the slot, so it shows a panel when the list arrives and drops it when it goes.
  usePluginPanels()
  const workspaceApps = React.useMemo(() => workspaceAppsFor(account?.role, account?.permissions),
    [account?.role, account?.permissions])
  // The mention editor is a chunk of its own. Fetched while the session loads, it is in the composer's first draw.
  const writesMentions = Boolean(account)
  React.useEffect(() => {
    if (writesMentions) void preloadPromptInput()
  }, [writesMentions])
  const {
    route,
    githubReturn,
    setGitHubReturn,
    gitLabReturn,
    slackError,
    clearSlackError,
    navigate: navigateRoute,
  } = useAppRoute(workspaceApps)
  usePageUsage(route)
  // Settings is one tap from every page, so its code is fetched while the page is idle instead of on that tap.
  const signedIn = Boolean(account)
  React.useEffect(() => { if (signedIn) return Settings.preloadWhenIdle() }, [signedIn])
  const routeRef = React.useRef(route)
  routeRef.current = route
  const activeTab = route.tab
  const activeTabId = routeTabId(route)
  const boardScope = route.tab === "board" ? route.scope : defaultBoardScope
  const lastBoardScope = React.useRef(boardScope)
  const lastSettingsRoute = React.useRef<SettingsRoute>({ tab: "settings", section: "profile" })
  const lastSkillQuery = React.useRef(route.tab === "customizations" && route.section === "skills" ? route.q : "")
  if (route.tab === "board") {
    lastBoardScope.current = route.scope
  }
  if (route.tab === "settings") lastSettingsRoute.current = { tab: "settings", section: route.section, peopleTab: route.peopleTab }
  if (route.tab === "customizations" && route.section === "skills" && !route.skillName) lastSkillQuery.current = route.q
  const [sessionsCollapsed, setSessionsCollapsed] = React.useState(false)
  const [settingsCollapsed, setSettingsCollapsed] = React.useState(false)
  const [boardAction, setBoardAction] = React.useState<OrganizationAction>()
  const [boardDeleting, setBoardDeleting] = React.useState<Session>()
  const [folders, setFolders] = React.useState<SessionFolder[]>([])
  const [foldersLoaded, setFoldersLoaded] = React.useState(false)
  const [homeProject, setHomeProject] = React.useState<string | null>()
  const defaultProject = folders.find(folder => folder.isDefault)?.id
  const [incognito, setIncognito] = React.useState<IncognitoMode>()
  const homeFolderId = homeProject === null ? null
    : folders.some(folder => folder.id === homeProject) ? homeProject : defaultProject
  const [sessions, setSessions] = React.useState<Session[]>([])
  const sessionsRef = React.useRef(sessions)
  sessionsRef.current = sessions
  // Navigating away also discards any skill waiting for this chat's editor.
  const [retainedSessionId, setRetainedSessionId] = React.useState<string | null>(
    () => (route.tab === "sessions" ? route.sessionId : null),
  )
  const [pendingSkillState, setPendingSkillState] = React.useState<{
    sessionId: string | null
    skill: SkillRef
  } | null>(null)
  const [approvalTarget, setApprovalTarget] = React.useState<{ sessionId: string | null; id: string }>()
  const approvalTargetRef = React.useRef(approvalTarget)
  // The comment a notification was about, which its session opens on.
  const [commentTarget, setCommentTarget] = React.useState<{ sessionId: string | null; seq: number }>()
  approvalTargetRef.current = approvalTarget
  const activeSessionId = route.tab === "sessions" ? route.sessionId : retainedSessionId
  // A phone that opens a session link shows the session, not the list, so the list waits for the session.
  const phone = usePhone()
  const [linkedSessionId] = React.useState(activeSessionId)
  const [listHold] = React.useState(() => holdSessionList(phone && Boolean(linkedSessionId)))
  React.useEffect(() => {
    if (!phone || activeSessionId !== linkedSessionId || route.tab !== "sessions") listHold.release()
  }, [phone, activeSessionId, linkedSessionId, route.tab, listHold])
  React.useEffect(() => whenMobileMenuOpens(() => { listHold.release() }), [listHold])
  // Most visits open a session next, so Home fetches the transcript's code once it is idle instead of on the tap.
  React.useEffect(() => preloadTranscriptWhenIdle(), [])
  // A chosen session needs that code at once: it is requested alongside the session's events, not after they arrive.
  React.useEffect(() => { if (activeSessionId) void loadTranscript().catch(() => {}) }, [activeSessionId])
  const activeSessionIdRef = React.useRef(activeSessionId)
  const composerDrafts = useComposerDrafts()
  // One read for the tab's count and the Notifications page.
  const notifications = useNotifications(account?.id, Boolean(account))
  const creationGeneration = React.useRef(0)
  // Counts the times the person left a composer, so a send can tell whether they are still there.
  const composerExits = React.useRef(0)
  const prevTabRef = React.useRef(route.tab)
  if (activeSessionIdRef.current !== activeSessionId) {
    creationGeneration.current++
    composerExits.current++
    activeSessionIdRef.current = activeSessionId
  }
  if (prevTabRef.current === "sessions" && route.tab !== "sessions") {
    creationGeneration.current++
    composerExits.current++
  }
  const composerVisit = composerExits.current
  prevTabRef.current = route.tab
  React.useLayoutEffect(() => {
    if (route.tab === "sessions") {
      setRetainedSessionId(route.sessionId)
    } else {
      setPendingSkillState(null)
    }
    setApprovalTarget(current => route.tab === "sessions" && route.sessionId === current?.sessionId ? current : undefined)
    closeMobileMenu()
  }, [route])
  const pendingSkill = route.tab === "sessions" && pendingSkillState && pendingSkillState.sessionId === activeSessionId
    ? pendingSkillState.skill
    : undefined
  const pendingSkillRef = React.useRef(pendingSkill)
  pendingSkillRef.current = pendingSkill
  const navigate = React.useCallback((next: AppRoute, options?: { replace?: boolean; pendingSkill?: SkillRef; approvalId?: string; eventSeq?: number }) => {
    setApprovalTarget(next.tab === "sessions" && options?.approvalId
      ? { sessionId: next.sessionId, id: options.approvalId } : undefined)
    setCommentTarget(next.tab === "sessions" && options?.eventSeq !== undefined
      ? { sessionId: next.sessionId, seq: options.eventSeq } : undefined)
    if (next.tab === "sessions") {
      setRetainedSessionId(next.sessionId)
      setPendingSkillState(options?.pendingSkill ? { sessionId: next.sessionId, skill: options.pendingSkill } : null)
    } else {
      setPendingSkillState(null)
    }
    closeMobileMenu()
    navigateRoute(next, { replace: options?.replace })
  }, [navigateRoute])
  const navigateSession = React.useCallback((
    id: string | null,
    options?: { replace?: boolean; pendingSkill?: SkillRef; approvalId?: string; eventSeq?: number },
  ) => {
    if (options?.replace && routeRef.current.tab !== "sessions") {
      setRetainedSessionId(id)
      setPendingSkillState(null)
      return
    }
    navigate({ tab: "sessions", sessionId: id }, options)
  }, [navigate])
  const [activeSession, setActiveSession] = React.useState<Session | null>(null)
  const activeSessionRef = React.useRef(activeSession)
  activeSessionRef.current = activeSession
  const newSession = React.useRef<{ session: Session; events: SessionEvent[]; runs: Run[]; approvals: Approval[] } | null>(null)
  const addSkill = (skill: SkillRef) => {
    const selected = activeSession?.id === activeSessionId ? activeSession : sessions.find(s => s.id === activeSessionId)
    const targetId = selected ? (takesSkills(selected) ? selected.id : null) : (sessionLoadError ? null : activeSessionId)
    navigateSession(targetId, { pendingSkill: skill })
  }
  React.useEffect(() => {
    if (pendingSkill && activeSession?.id === activeSessionId && !takesSkills(activeSession)) {
      navigateSession(null, { pendingSkill })
    }
    // Choosing a skill for a new unpersonalized chat makes it a personalized one.
    if (pendingSkill && !activeSessionId) setIncognito(mode => mode && "personalized")
  }, [pendingSkill, activeSession, activeSessionId, navigateSession])
  const [timeline, setTimeline] = React.useState(emptyTimeline)
  const [runs, setRuns] = React.useState<Run[]>([])
  const runsRef = React.useRef(runs)
  runsRef.current = runs
  const [approvals, setApprovals] = React.useState<Approval[]>([])
  // Who was asked into the open session and who has answered. Known to its owner and to the people asked.
  const [asks, setAsks] = React.useState<AskedPerson[]>(noAsks)
  const [streamState, setStreamState] = React.useState<StreamState>("open")
  const transcriptRef = React.useRef<ReturnType<typeof openSessionTranscript> | null>(null)
  // Requests for earlier history that wait until the session's loaded conversation is drawn.
  const transcriptWaits = React.useRef(new Set<{ sessionId: string; run: () => void }>())
  const transcriptDrawn = React.useCallback((sessionId: string) => {
    for (const waiting of [...transcriptWaits.current]) if (waiting.sessionId === sessionId) waiting.run()
  }, [])
  const slackSessions = useSlackSessions(sessions, activeSessionId)
  const slackSessionsRef = React.useRef(slackSessions)
  slackSessionsRef.current = slackSessions
  const { project, changed, names: slackNames, channelName, failed: threadFailed, retry: retryThread, destination: slackDestination, repliesShared } = useSlackThread(
    activeSessionId, Boolean(activeSessionId && (slackSessions.has(activeSessionId)
      || (activeSession?.id === activeSessionId && activeSession.sharedBy && !activeSession.askedIn))),
    account?.id,
  )
  // A session refresh started before a decision may still list it as pending.
  const decidedApprovals = React.useRef(new Set<string>())
  const dismissApproval = React.useCallback((id: string) => {
    decidedApprovals.current.add(id)
    setApprovals(current => current.filter(a => a.id !== id))
  }, [])
  const [models, setModels] = React.useState<ModelItem[]>([])
  const [gatewayRevision, setGatewayRevision] = React.useState<string | null>(null)
  const gatewayWasConnected = React.useRef(account?.gatewayConnected)
  const [draftChoice, setDraftChoice] = React.useState<Partial<SessionDefaults>>()
  const accountId = account?.id
  const onHarnessCatalogLoaded = React.useCallback((result: Awaited<ReturnType<typeof api.harnesses>>) => {
    setDraftChoice(choice => retainEnabledDraftChoice(result.harnesses, choice))
  }, [])
  const { catalog: harnessCatalog, failed: harnessCatalogFailed, refresh: refreshHarnessCatalog, markFailed: markHarnessCatalogFailed } =
    useScopedCatalog(api.harnesses, onHarnessCatalogLoaded, accountId)
  const harnesses = harnessCatalog?.harnesses ?? noHarnesses
  const defaults = harnessCatalog?.defaults
  // Undefined until /api/harnesses reports the capability; stays undefined when
  // the catalog fails or an older server omits the field, so the composer
  // submits and lets the server decide instead of silently refusing.
  const queuesFollowUps = typeof harnessCatalog?.queuesFollowUps === "boolean" ? harnessCatalog.queuesFollowUps : undefined
  const yoloAllowed = harnessCatalogAllowsYolo(harnessCatalog)
  const [sessionChoice, setSessionChoice] = React.useState<SessionDefaults>(initialDefaults)
  const [profileState, setProfileState] = React.useState<{ owner?: string; profiles: SessionProfiles }>()
  const [appliedProfile, setAppliedProfile] = React.useState<AppliedProfile>()
  const profileApplyRequests = React.useRef(new Map<string, symbol>())
  const [profileFailure, setProfileFailure] = React.useState<{ owner: string; message: string }>()
  const profileRequest = React.useRef(0)
  const profiles = profileState?.owner === accountId ? profileState?.profiles : undefined
  const profileError = profileFailure?.owner === accountId ? profileFailure?.message ?? "" : ""
  const personalDefaults = defaults && resolveSessionPreference(account?.sessionPreference, defaults,
    id => harnesses.some(harness => harness.id === id), models, profiles)
  const composerDefaults = personalDefaults ?? defaults
  const draft = resolveDraftChoice(models, draftChoice)
  const { harnessId: selectedHarness, modelId: selectedModel } = activeSessionId
    ? sessionChoice : selectDraftDefaults(models, composerDefaults ?? initialDefaults, draft)
  const refreshProfiles = React.useCallback(async () => {
    if (!accountId) return
    const request = ++profileRequest.current
    setProfileFailure(undefined)
    try {
      const { profiles } = await api.profiles()
      // The profiles are read again on every window focus. Unchanged ones must not redraw the page.
      if (request === profileRequest.current) setProfileState(current => keepSame(current, { owner: accountId, profiles }))
    } catch (err) {
      if (request === profileRequest.current) setProfileFailure({ owner: accountId, message: errorMessage(err) })
    }
  }, [accountId])
  React.useEffect(() => {
    if (activeTab === "sessions" || activeTab === "settings" || activeTab === "board") void refreshProfiles()
    window.addEventListener("focus", refreshProfiles)
    return () => {
      ++profileRequest.current
      window.removeEventListener("focus", refreshProfiles)
    }
  }, [activeTab, refreshProfiles])
  // An admin can connect the gateway from another session, so a page still offering to connect asks again.
  const gatewayMissing = activeTab === "customizations" && account?.gatewayConnected === false
  React.useEffect(() => {
    if (!gatewayMissing) return
    let current = true
    const check = async () => {
      try {
        const response = await fetch("/api/me", { cache: "no-store" })
        if (!response.ok) return
        const { gatewayConnected, gatewaySignIn, personalGateway, skillsEnabled, skillsHubUrl, usageUrl } = await response.json() as Partial<GatewayAccount>
        if (!current || !gatewayConnected) return
        onAccountChange({ gatewayConnected, gatewaySignIn, personalGateway, skillsEnabled, skillsHubUrl, usageUrl })
      } catch { /* Keep the current state if the check fails. */ }
    }
    void check()
    window.addEventListener("focus", check)
    return () => {
      current = false
      window.removeEventListener("focus", check)
    }
  }, [gatewayMissing, onAccountChange])
  const onProfilesChange = (profiles: SessionProfiles) => {
    ++profileRequest.current
    setProfileState({ owner: accountId, profiles })
    setProfileFailure(undefined)
  }
  const transcriptCache = React.useMemo(() => new SessionTranscriptCache(), [accountId])
  // A row about to be opened asks for its session before the click lands. The open session and one kept from a
  // visit need no full request, and a press on either still ends the request an earlier press left running.
  const sessionPrefetch = React.useMemo(() => new SessionDetailPrefetch((id: string, signal) => api.getSession(id, false, signal)), [accountId])
  React.useEffect(() => {
    const press = {
      start: (id: string) => id !== activeSessionIdRef.current && !transcriptCache.keep(id) ? sessionPrefetch.start(id) : sessionPrefetch.cancel(),
      cancel: (id: string) => sessionPrefetch.cancel(id),
    }
    sessionPress.current = press
    return () => {
      sessionPrefetch.cancel()
      if (sessionPress.current === press) sessionPress.current = null
    }
  }, [transcriptCache, sessionPrefetch])
  const [sessionError, setSessionError] = React.useState("")
  const pinningSessionsRef = React.useRef(new Set<string>())
  const [feedbackNotice, setFeedbackNotice] = React.useState("")
  const [sessionLoadError, setSessionLoadError] = React.useState("")
  const [sessionLoadAttempt, setSessionLoadAttempt] = React.useState(0)
  const [recentSessionsError, setRecentSessionsError] = React.useState("")
  const recentSessionsGeneration = React.useRef(0)
  const [modelError, setModelError] = React.useState("")
  const [modelLoadFailed, setModelLoadFailed] = React.useState(false)
  const [modelsLoading, setModelsLoading] = React.useState(true)
  const modelReloads = React.useRef(0)
  const awaitingPersonalProfile = account?.sessionPreference?.kind === "profile" && !profiles && !profileError
  const personalDefaultStatus = draftPreferenceCatalogStatus(account?.sessionPreference, undefined, defaults, harnessCatalogFailed, awaitingPersonalProfile)
  const preferenceCatalogStatus = draftChoice ? undefined : personalDefaultStatus
  const awaitingPersonalDefault = !activeSessionId && preferenceCatalogStatus === "loading"
  const modelFor = (harness: string) => modelForHarness(models, harness)
  const openSession = activeSession?.id === activeSessionId ? activeSession : null
  const setSelectedHarness = (harness: string) => {
    keepSessionChoice(initializedSessionSelection, openSession, true)
    if (activeSessionId) setSessionChoice({ harnessId: harness, modelId: modelFor(harness) ?? selectedModel })
    else setDraftChoice(selectDraftHarness(models, harness, draft))
  }
  const setSelectedModel = async (modelId: string) => {
    if (activeSession?.isBotChat) {
      await switchSessionHarness(activeSession.harnessId, modelId)
      return
    }
    keepSessionChoice(initializedSessionSelection, openSession)
    if (activeSessionId) setSessionChoice({ harnessId: selectedHarness, modelId })
    else setDraftChoice(current => ({ ...current, modelId }))
  }
  const [draftEffort, setDraftEffort] = React.useState<ReasoningEffort | null>(null)
  // A new model isn't persisted until send. Keep its pick off the previous model.
  const switchingModel = activeSessionId && activeSession?.modelId !== selectedModel
  const pendingEffort = switchingModel ? draftEffort ?? undefined : undefined
  const selectedEffort = activeSessionId && !switchingModel ? activeSession?.reasoningEffort ?? null : draftEffort
  // A new session on the Settings default's model starts at the effort saved with that default.
  const defaultEffort = !activeSessionId && selectedModel === composerDefaults?.modelId ? composerDefaults.reasoningEffort ?? null : null
  React.useEffect(() => setDraftEffort(defaultEffort), [activeSessionId, selectedModel, gatewayRevision, defaultEffort])
  const setSelectedEffort = async (reasoningEffort: ReasoningEffort | null) => {
    if (!activeSessionId || switchingModel) {
      setDraftEffort(reasoningEffort)
      return
    }
    const { session } = await api.setSessionEffort(activeSessionId, reasoningEffort)
    // Saved as the newest revision, so a snapshot requested before the save cannot put the old level back.
    // Whatever else that snapshot carried is asked for again. A save that lands after its session was left
    // changes nothing here, and the session now open keeps loading undisturbed.
    const saved = applySavedChange(() => activeSessionIdRef.current === session.id, sessionRefreshRef, appliedSessionRevision, () =>
      setActiveSession(current => current && current.id === session.id
        ? { ...current, reasoningEffort: session.reasoningEffort } : current))
    if (saved) void refreshAfterSessionChange(session.id)
  }
  React.useEffect(() => {
    const desktop = window.matchMedia("(min-width: 721px)")
    const handleResize = () => { if (desktop.matches) closeMobileMenu() }
    desktop.addEventListener("change", handleResize)
    return () => desktop.removeEventListener("change", handleResize)
  }, [])

  React.useEffect(() => {
    const label = navTab.get(activeTabId)?.label
    if (activeTabId !== "sessions" && label) document.title = `${label} · Moyai`
  }, [activeTabId])

  const sessionRefreshRef = React.useRef(0)
  const appliedSessionRevision = React.useRef(0)
  const initializedSessionSelection = React.useRef<string | null>(null)
  // Runs the stream reported finished, kept until a later-issued refresh
  // acknowledges them or the session view resets. Every snapshot funnels
  // through here so no fetch path can apply one unsettled.
  const settledRuns = React.useRef(new Map<string, FinishedRunSettlement>())
  const applySessionState = React.useCallback((fresh: { session: Session; runs: Run[]; approvals: Approval[]; asks?: AskedPerson[] }, revision = 0) => {
    const detail = settleSessionSnapshot(fresh, settledRuns.current, revision)
    setAsks(current => keepSame(current, fresh.asks ?? noAsks))
    // A refresh often returns what is already shown. Keeping what it did not change keeps the view from redrawing.
    setActiveSession(current => keepSame<Session | null>(current, detail.session))
    initializeSessionChoice(initializedSessionSelection, detail.session, setSessionChoice)
    setRuns(current => keepSame(current, detail.runs))
    const pending = detail.approvals.filter(a => !decidedApprovals.current.has(a.id))
    setApprovals(current => keepSame(current, pending))
    return detail
  }, [])

  React.useLayoutEffect(() => {
    const current = routeRef.current
    const resolved = resolveBoardRoute(current, foldersLoaded ? folders : undefined)
    if (resolved !== current) navigate(resolved, { replace: true })
  }, [folders, foldersLoaded, navigate, route])

  const selectTab = (tab: string) => {
    closeMobileMenu()
    if (routeTabId(routeRef.current) === tab) return
    if (tab === "board") navigate({ tab: "board", scope: lastBoardScope.current, q: "", harnessId: null })
    else if (tab === "settings") navigate(lastSettingsRoute.current)
    else navigate(defaultRoute(tab))
  }

  const selectSession = (id: string | null) => {
    navigateSession(id)
  }

  const openBotSession = (id: string, { draft, replace }: { draft?: string; replace?: boolean } = {}) => {
    // A new bot can start with an example message, ready to change or send.
    if (draft) composerDrafts.open(id).setMessage({ text: draft, mentions: [] })
    setSessionsCollapsed(false)
    navigate({ tab: "sessions", sessionId: id }, { replace })
    // A chat the list already holds is not new to it, and reading the whole list again would hold up the chat.
    if (!sessions.some(session => session.id === id)) void refreshSessions().catch(() => {})
  }

  const canManageGateway = Boolean(account?.permissions?.includes("gateway.manage"))
  function applyGatewaySettings(settings: GatewaySettingsView) {
    // The models and voices are asked for again right here, so the account saying it is connected need not do it.
    gatewayWasConnected.current = Boolean(settings.url)
    setSpeechRevision(revision => revision + 1)
    setGatewayRevision(settings.updatedAt)
    onAccountChange({
      gatewaySignIn: Boolean(account?.subject && settings.method === "token-exchange"),
      personalGateway: settings.method === "personal-key" && !account?.subject,
      skillsEnabled: account?.signIn === "sso" ? settings.method !== "personal-key" : settings.supportsPasswordSkills,
      skillsHubUrl: settings.url + "/ui/skills",
      gatewayConnected: Boolean(settings.url),
      usageUrl: gatewayUsageUrl(settings.url) ?? undefined,
    })
  }
  function openSettings(section: SettingsSection, peopleTab?: SettingsRoute["peopleTab"]) {
    navigate({ tab: "settings", section, peopleTab })
  }
  function openConnection(provider?: ConnectionProvider, workspace?: true) {
    closeMobileMenu()
    navigate({ tab: "settings", section: "connections", provider, workspace })
  }
  const replaceSettingsSection = React.useCallback((section: SettingsSection) => {
    if (routeRef.current.tab === "settings") navigate({ tab: "settings", section }, { replace: true })
  }, [navigate])
  function selectBoardScope(scope: BoardScope) {
    const current = routeRef.current
    if (current.tab === "board") navigate({ ...current, scope })
  }
  const openSlackSettings = canManageWorkspaceApp(workspaceApps, "slack") ? () => openConnection("slack", true) : undefined
  const openGitHubSettings = () => openConnection("github", canManageWorkspaceApp(workspaceApps, "github") ? true : undefined)

  const lastAppliedSessionsGeneration = React.useRef(0)
  const onSessionsAppliedRef = React.useRef<(() => void) | null>(null)
  // True while the list stream is open. It reports every change to this person's own sessions, so their
  // events do not have to reload the list.
  const sessionListLive = React.useRef(false)

  const sharedRetry = React.useRef<number | undefined>(undefined)
  React.useEffect(() => () => window.clearTimeout(sharedRetry.current), [])

  // Settles when the newest whole-list request has, so a row refresh can land after it, on rows that list holds.
  const sessionListOut = React.useRef<Promise<unknown>>(Promise.resolve())
  // The rows the list stream speaks for: this person's own. A teammate's shared session is not among them.
  const ownSessions = React.useRef<ReadonlySet<string>>(new Set())
  const refreshSessions = React.useCallback(
    (accept: () => boolean = () => true) =>
      sessionListOut.current = refreshRecentSessions(
        () => api.listSessions(),
        recentSessionsGeneration,
        accept,
        (nextSessions, nextFolders, pending) => {
          // The list is read again after most events. One that comes back unchanged keeps its identity, so nothing redraws.
          setFolders(previous => keepSame(previous, nextFolders))
          setFoldersLoaded(true)
          lastAppliedSessionsGeneration.current = recentSessionsGeneration.current
          ownSessions.current = ownSessionIds(nextSessions)
          // A session that comes back unchanged in a list that changed keeps its identity too, so its row is not built again.
          setSessions(previous => keepUnchanged(previous, keepPendingSessions(previous, nextSessions, pending)))
          window.clearTimeout(sharedRetry.current)
          if (pending.length) sharedRetry.current = window.setTimeout(() => void refreshSessions(accept).catch(() => {}), 3_000)
          onSessionsAppliedRef.current?.()
        },
        setRecentSessionsError,
      ),
    [],
  )

  React.useEffect(() => {
    let cancelled = false
    // One counter orders every model load, so whichever started last is the only one applied.
    const reloads = ++modelReloads.current
    setModelError("")
    setModelLoadFailed(false)
    setModelsLoading(true)
    const failed = (error: unknown) => {
      if (!cancelled) setModelError(error instanceof Error ? error.message : String(error))
    }
    const catalog = Promise.all([
      refreshHarnessCatalog(() => !cancelled).catch(error => {
        if (!cancelled) markHarnessCatalogFailed()
        failed(error)
      }),
      api.models().then((r) => {
        if (cancelled || reloads !== modelReloads.current) return
        setModelsLoading(false)
        const sorted = sortModels(r.models)
        setModels(sorted)
        if (accountId && !sorted.length) setModelError(NO_MODELS)
      }),
    ])
    // Nothing is held once the first list has been asked for, so a later run of this effect asks at once.
    const listAsked = listHold.released
    // A page that went away while the list was held asks for nothing.
    const startupList = listAsked.then(() => cancelled ? undefined : refreshSessions(() => !cancelled))
    void runStartupFetches(
      catalog,
      startupList,
      (error) => {
        if (cancelled || reloads !== modelReloads.current) return
        setModelLoadFailed(true)
        setModelsLoading(false)
        setModels([])
        failed(error)
      },
      () => {},
    )
    let retryTimer: number | undefined
    let retryDelayMs = 1_000
    const clearRetry = () => {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer)
        retryTimer = undefined
      }
    }
    onSessionsAppliedRef.current = () => {
      clearRetry()
      retryDelayMs = 1_000
    }
    const scheduleRetry = (requiredGeneration: number) => {
      if (cancelled || lastAppliedSessionsGeneration.current >= requiredGeneration) return
      clearRetry()
      const delay = retryDelayMs
      retryDelayMs = Math.min(retryDelayMs * 2, 10_000)
      retryTimer = window.setTimeout(syncSessionsFromStream, delay)
    }
    const syncSessionsFromStream = afterStartupList(startupList, () => {
      if (cancelled) return
      clearRetry()
      const requiredGeneration = recentSessionsGeneration.current + 1
      // A request that was overtaken retries only if the newer one did not bring the list up to date.
      const retryIfBehind = async () => {
        const list = { applied: lastAppliedSessionsGeneration, out: sessionListOut }
        if (await sessionListBehind(requiredGeneration, list)) scheduleRetry(requiredGeneration)
      }
      void refreshSessions(() => !cancelled).then(
        retryIfBehind,
        (error) => {
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return
          return retryIfBehind()
        },
      )
    })
    const listChanged = followSessionList({
      // A whole-list request that is still out goes first, so this one names its answer and costs a 304
      // unless the list changed, instead of a second download beside it. The next change waits for this one.
      refreshAll: async () => {
        // A list still held for the session is asked for first, so this waits for that request like any other.
        await listAsked
        await listRequestSettled(sessionListOut)
        syncSessionsFromStream()
        return sessionListOut.current
      },
      refreshRows: (ids, wanted, also) => refreshSessionRows(api.listSessionRows, ids, {
        issued: recentSessionsGeneration, applied: lastAppliedSessionsGeneration, out: sessionListOut,
        has: id => ownSessions.current.has(id),
      }, () => !cancelled && wanted(), (rows, placed) => {
        // A new session joins the rows the stream speaks for, and a removed one leaves them.
        ownSessions.current = new Set([...ownSessions.current, ...placed.added].filter(id => !placed.removed.includes(id)))
        setSessions(previous => replaceSessionRows(previous, rows, placed))
      }, also),
    })
    const unsubscribeSessions = typeof EventSource === "undefined"
      ? undefined
      : subscribeSessions((ids, also) => void listChanged(ids, also), state => { sessionListLive.current = state === "open" })
    return () => {
      cancelled = true
      onSessionsAppliedRef.current = null
      sessionListLive.current = false
      clearRetry()
      unsubscribeSessions?.()
    }
  }, [refreshSessions, refreshHarnessCatalog, markHarnessCatalogFailed, accountId, gatewayRevision, listHold])

  React.useEffect(() => {
    appliedSessionRevision.current = ++sessionRefreshRef.current
    decidedApprovals.current.clear()
    settledRuns.current.clear()
    transcriptRef.current = null
    setSessionLoadError("")
    if (!activeSessionId) {
      initializedSessionSelection.current = null
      setActiveSession(null)
      setTimeline(emptyTimeline)
      setRuns([])
      setApprovals([])
      setAsks(noAsks)
      setStreamState("open")
      return
    }
    setAsks(noAsks)
    setSessionError("")
    setStreamState("connecting")
    let cancelled = false
    let shownEarly = false
    let lastActiveRun: string | null = null
    let wasReconnecting = false
    let expectFinishedRunId: string | null = null
    let expectFinishedRevision = 0
    let terminalRetriesLeft = 0
    let terminalRetryTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleTerminalRetry = () => {
      if (cancelled || !expectFinishedRunId || terminalRetryTimer) return
      if (terminalRetriesLeft <= 0) {
        expectFinishedRunId = null
        return
      }
      terminalRetriesLeft -= 1
      terminalRetryTimer = setTimeout(() => {
        terminalRetryTimer = undefined
        if (!cancelled) void syncSession()
      }, 250)
    }
    const syncSession = coalesceSessionRefresh(() => refreshSessionDetailAndList(
      sessionRefreshRef,
      () => cancelled,
      async (revision, accept) => {
        await api.getSession(activeSessionId, true).then((fresh) => {
          if (cancelled) return
          applySessionRevision(revision, appliedSessionRevision, () => {
            const detail = applySessionState(fresh, revision)
            // An omitted run is finished, but a session row read before the
            // finish can still pair it with a stale live status; keep retrying
            // until the snapshot also explains the session's status.
            if (
              expectFinishedRunId &&
              revision > expectFinishedRevision &&
              !detail.runs.some(r => r.id === expectFinishedRunId && !r.finishedAt) &&
              sessionStatusSettled(detail.session, detail.runs)
            ) {
              expectFinishedRunId = null
              terminalRetriesLeft = 0
              clearTimeout(terminalRetryTimer)
              terminalRetryTimer = undefined
            }
          })
          if (expectFinishedRunId && revision > expectFinishedRevision) scheduleTerminalRetry()
        }).catch(() => {
          if (accept()) setSessionError("Couldn’t refresh this session.")
          if (expectFinishedRunId && revision > expectFinishedRevision) scheduleTerminalRetry()
        })
      },
      // The list stream reports this person's own rows. A shared session's changes wake its owner's stream,
      // not this one, so for those, and without the stream, the whole list is loaded as before.
      // A list still held for the session is asked for as soon as the session is drawn, so not here as well.
      () => listHold.holding() || (sessionListLive.current && ownSessions.current.has(activeSessionId))
        ? Promise.resolve() : refreshSessions().catch(() => {}),
    ), () => cancelled)

    const initial = newSession.current
    newSession.current = null
    const frames = pacedFrames()
    const transcript = openSessionTranscript({
      id: activeSessionId,
      cache: transcriptCache,
      initial: initial?.session.id === activeSessionId ? initial : undefined,
      revision: { issued: sessionRefreshRef, applied: appliedSessionRevision },
      getSession: timedSessionLoad((id, metadataOnly) => {
        const asked = !metadataOnly && sessionPrefetch.take(id)
        if (!asked) return api.getSession(id, metadataOnly)
        // The request a press started may already have its answer. The tap is drawn first, as on any other open.
        const painted = afterPaint()
        return asked.then(async detail => {
          await painted
          return detail
        })
      }),
      getHistory: api.getSessionHistory,
      whenDrawn: (callback) => {
        // The transcript says when what is loaded is on screen. A session that shows none still gets its history, later.
        const waiting = { sessionId: activeSessionId, run: () => { cancel(); callback() } }
        const timer = setTimeout(waiting.run, 10_000)
        const cancel = () => { clearTimeout(timer); transcriptWaits.current.delete(waiting) }
        transcriptWaits.current.add(waiting)
        return cancel
      },
      subscribe: subscribeSessionEvents,
      requestFrame: frames.request,
      cancelFrame: frames.cancel,
      onLoaded: (detail) => {
        setSessionLoadError("")
        applySessionState(detail)
      },
      onRemembered: (events) => {
        // A session that is already on screen keeps what it shows until its metadata arrives.
        const row = activeSessionRef.current?.id === activeSessionId ? undefined : rememberedSessionRow(
          sessionsRef.current, activeSessionId, accountId, slackSessionsRef.current.has(activeSessionId) || fromSlack(events),
          approvalTargetRef.current?.sessionId === activeSessionId)
        if (!row) return false
        shownEarly = true
        setActiveSession(row)
        // The row can be behind on the model, so the metadata still makes the first lasting choice,
        // unless the person picks one before it arrives.
        initializedSessionSelection.current = null
        setSessionChoice({ harnessId: row.harnessId, modelId: row.modelId })
        // Approvals still listed belong to the session that was open before.
        setApprovals([])
        // The answer often lands while this first draw is still rendering, and applying it then would put a second
        // full render in front of the paint. Two frames let the draw reach the screen. A tab that is not drawing
        // frames gets its metadata after a short wait instead.
        return new Promise<void>(resolve => {
          if (document.hidden) return resolve()
          const timer = window.setTimeout(resolve, 500)
          requestAnimationFrame(() => requestAnimationFrame(() => {
            window.clearTimeout(timer)
            resolve()
          }))
        })
      },
      onMissingRuns: () => { void syncSession() },
      onTimeline: (next) => {
        listHold.release()
        setTimeline(next)
      },
      // Rows above the ones on screen can wait for a keystroke or a touch.
      onHistory: (next) => React.startTransition(() => setTimeline(next)),
      onEvent: (evt) => {
        changed(evt)
        // A comment asks people in or answers one, so who was asked and who has answered is read again.
        if (evt.kind === "comment") void syncSession()
        if ((evt.kind === "approval_decision" || evt.kind === "approval_expired") && typeof evt.payload.approvalId === "string") {
          dismissApproval(evt.payload.approvalId)
        }
        // A queued turn can still look idle when the user message arrives.
        // Durable claims publish a status event; activity is a fallback for older servers.
        const firstActivity = (evt.kind === "tool_call" || evt.kind === "assistant_delta" || evt.kind === "thought_delta" || evt.kind === "plan") && evt.runId !== lastActiveRun
        if (firstActivity) lastActiveRun = evt.runId
        if (
          firstActivity ||
          evt.kind === "user_message" ||
          evt.kind === "status" ||
          evt.kind === "sandbox_resumed" ||
          evt.kind === "assistant_message" ||
          evt.kind === "task_started" ||
          evt.kind === "task_result" ||
          evt.kind === "sandbox_allocated" ||
          evt.kind === "sandbox_checkpointed" ||
          evt.kind === "sandbox_released" ||
          evt.kind === "approval_request" ||
          evt.kind === "approval_expired" ||
          evt.kind === "error"
        ) {
          if (isTerminalRunEvent(evt) && evt.runId) {
            expectFinishedRunId = evt.runId
            expectFinishedRevision = sessionRefreshRef.current
            terminalRetriesLeft = 2
            clearTimeout(terminalRetryTimer)
            terminalRetryTimer = undefined
            const settlement = recordInterruptedRun(settledRuns.current, evt, sessionRefreshRef.current)
            if (settlement) {
              setRuns(current => settleFinishedRun(current, settlement))
              setActiveSession(current => current?.id === evt.sessionId
                ? settleSessionStatus(current, runsRef.current, settlement)
                : current)
            }
          }
          void syncSession()
        }
      },
      onStreamState: (nextState) => {
        setStreamState(nextState)
        if (nextState === "reconnecting" || nextState === "closed") {
          wasReconnecting = true
        } else if (nextState === "open" && wasReconnecting) {
          wasReconnecting = false
          void syncSession()
        }
      },
      onReconnect: () => { wasReconnecting = true },
      onError: (error) => {
        // Letting a held list go asks for it, so it is not asked for a second time below.
        const listAsked = listHold.release()
        if (error instanceof ApiError && (error.status === 403 || error.status === 404 || error.status === 410)) {
          setSessionError(error.message)
          navigateSession(null, { replace: true, pendingSkill: pendingSkillRef.current })
        } else {
          setSessionLoadError(error.message)
          // The error and its Retry take the place of a session shown early, as they do on a first visit.
          if (shownEarly) setActiveSession(current => current?.id === activeSessionId ? null : current)
        }
        if (!listAsked) void refreshSessions().catch(() => {})
      },
    })
    transcriptRef.current = transcript

    return () => {
      cancelled = true
      clearTimeout(terminalRetryTimer)
      transcriptRef.current = null
      // However the next session was opened, its kept transcript must not be the one this close pushes out.
      if (activeSessionIdRef.current) transcriptCache.keep(activeSessionIdRef.current)
      transcript.close()
    }
  }, [activeSessionId, sessionLoadAttempt, applySessionState, dismissApproval, navigateSession, refreshSessions, transcriptCache, sessionPrefetch, changed, accountId, listHold])

  React.useEffect(() => {
    transcriptRef.current?.present(project)
  }, [activeSessionId, sessionLoadAttempt, transcriptCache, project])

  const harnessName = (id: string) => harnesses.find(h => h.id === id)?.name ?? id
  const refreshAfterSessionChange = (sessionId: string) => refreshSessionSnapshot(
    () => api.getSession(sessionId, true),
    sessionRefreshRef,
    appliedSessionRevision,
    () => activeSessionIdRef.current === sessionId,
    applySessionState,
  ).catch(() => {
    if (activeSessionIdRef.current === sessionId) setSessionError("Couldn’t refresh this session.")
  })

  async function switchSessionHarness(harnessId: string, modelId?: string, isCurrent = () => true) {
    if (!activeSessionId) return
    const fallbackModelId = modelId === undefined ? modelFor(harnessId) : undefined
    const { session } = activeSession?.isBotChat
      ? await api.switchHarness(activeSessionId, harnessId, modelId, fallbackModelId)
      : await api.switchHarness(activeSessionId, harnessId, modelId ?? fallbackModelId)
    if (isCurrent() && activeSessionIdRef.current === activeSessionId) {
      if (session.id === activeSessionId) {
        await refreshSessionSnapshot(
          () => api.getSession(session.id, true),
          sessionRefreshRef,
          appliedSessionRevision,
          () => isCurrent() && activeSessionIdRef.current === session.id,
          applySessionState,
        )
      } else {
        navigateSession(session.id)
      }
    }
    void refreshSessions().catch(() => {})
    return session
  }

  const applyProfile = async (name: string, profile: SessionProfile) => {
    if (!harnesses.some(harness => harness.id === profile.harnessId)) throw new Error("This profile’s harness is unavailable.")
    if (!models.some(model => model.id === profile.modelId && modelAvailableForHarness(model, profile.harnessId))) throw new Error("This profile’s model is unavailable.")
    const { isCurrent, finish } = beginProfileApply(profileApplyRequests.current, accountId, activeSessionId)
    try {
      let sessionId = activeSessionId
      if (!activeSessionId) setDraftChoice(profile)
      else if (activeSession?.isBotChat || profile.harnessId !== selectedHarness) {
        const session = await switchSessionHarness(profile.harnessId, profile.modelId, isCurrent)
        if (session) sessionId = session.id
      } else {
        keepSessionChoice(initializedSessionSelection, openSession)
        setSessionChoice(profile)
      }
      if (isCurrent() && (activeSessionIdRef.current === activeSessionId || activeSessionIdRef.current === sessionId)) {
        setAppliedProfile({ accountId, sessionId, name })
      }
    } finally {
      finish()
    }
  }

  const resolveCommandModel = (wanted: string, harnessId = selectedHarness) => {
    if (!models.length) {
      throw new Error(modelsLoading
        ? "The model catalog is still loading — try again in a moment."
        : "No models are available — reload the page or check the gateway connection.")
    }
    const offered = models.filter(model => modelAvailableForHarness(model, harnessId))
    const match = offered.find(m => m.id.toLowerCase() === wanted.toLowerCase())
      ?? offered.find(m => m.id.toLowerCase().split("/").at(-1) === wanted.toLowerCase())
    if (!match) throw new Error(`Couldn’t find model “${wanted}” in your catalog. Pick one from the Model dropdown.`)
    return match.id
  }

  // Executes a !model / !harness / !help composer command instead of starting a turn.
  const runComposerCommand = async (command: ComposerCommand) => {
    setFeedbackNotice("")
    if (command.action === "help") {
      setFeedbackNotice(composerCommandHelp)
      return
    }
    if (command.action === "slack-only") {
      setFeedbackNotice(`!${command.keyword} manages Slack threads — send it as a reply in a Slack thread.`)
      return
    }
    if (command.action === "pin") {
      if (!activeSessionId) throw new Error("Open a session first, then pin it there.")
      await api.setSessionPinned(activeSessionId, command.pinned)
      await refreshSessions().catch(() => {})
      setFeedbackNotice(command.pinned ? "Pinned to your sidebar." : "Unpinned. It’s still in your sidebar.")
      return
    }
    const current = activeSessionId
      ? `This session runs ${harnessName(selectedHarness)} with model ${modelLabel(selectedModel)}.`
      : `This draft uses ${harnessName(selectedHarness)} and model ${modelLabel(selectedModel)}.`
    if (command.action === "model") {
      if (!command.modelId) {
        setFeedbackNotice(`${current} Pick another from the Model dropdown or send !model <model-id>.`)
        return
      }
      const modelId = resolveCommandModel(command.modelId)
      await setSelectedModel(modelId)
      setFeedbackNotice(`Using ${modelLabel(modelId)} from the next turn.`)
      return
    }
    if (!harnesses.length) throw new Error("The harness list is unavailable. Wait for it to load or reload the page.")
    const available = harnesses.map(h => h.id).join(", ")
    if (!command.harnessId) {
      setFeedbackNotice(`${current} Available harnesses: ${available}.`)
      return
    }
    const target = findHarness(harnesses, command.harnessId)
    if (!target) throw new Error(`Unknown harness “${command.harnessId}”. Available harnesses: ${available}.`)
    const modelId = command.modelId ? resolveCommandModel(command.modelId, target.id) : undefined
    if (!activeSessionId) {
      setSelectedHarness(target.id)
      if (modelId) await setSelectedModel(modelId)
      setFeedbackNotice(`This draft uses ${target.name}${modelId ? ` and model ${modelLabel(modelId)}` : ""}.`)
      return
    }
    if (target.id === selectedHarness) {
      if (modelId) {
        await setSelectedModel(modelId)
        setFeedbackNotice(`Already running ${target.name}; using ${modelLabel(modelId)} from the next turn.`)
      } else {
        setFeedbackNotice(`${current} Pick a different harness to switch: ${available}.`)
      }
      return
    }
    const session = await switchSessionHarness(target.id, modelId)
    if (session) setFeedbackNotice(`Switched to ${target.name} with model ${modelLabel(session.modelId)}${session.id === activeSessionId ? "." : " in a linked session."}`)
  }

  const submitSessionMessage = (sessionId: string, send: () => Promise<{ run?: Run }>) =>
    applySubmittedRun(
      async () => (await send()).run,
      sessionRefreshRef,
      appliedSessionRevision,
      () => activeSessionIdRef.current === sessionId,
      run => setRuns(prev => prev.some(r => r.id === run.id) ? prev : [...prev, run]),
      async () => {
        const revision = ++sessionRefreshRef.current
        const fresh = await api.getSession(sessionId, true).catch(() => null)
        if (activeSessionIdRef.current !== sessionId) return
        if (!fresh) {
          if (revision === sessionRefreshRef.current) setSessionError("Couldn’t refresh this session.")
          return
        }
        applySessionRevision(revision, appliedSessionRevision, () => applySessionState(fresh, revision))
      },
    )

  const handleInterrupt = async () => {
    const sessionId = activeSessionId
    if (!sessionId) return
    const res = await api.interruptSession(sessionId)
    if (activeSessionIdRef.current === sessionId) {
      const revision = ++sessionRefreshRef.current
      const fresh = await api.getSession(sessionId, true).catch(() => null)
      if (fresh && activeSessionIdRef.current === sessionId) {
        applySessionRevision(revision, appliedSessionRevision, () => applySessionState(fresh, revision))
      }
    }
    if (!res.ok) {
      throw new Error("Could not stop the active run. It may have already finished or the runner is unreachable.")
    }
  }

  // `call` is a voice call's words from Home. They open the new session, ahead of the prompt or without one.
  const handleSubmitPrompt = async (prompt: string, mentions?: Mention[], uploads?: MessageFiles,
    call?: { said: TalkTurn[]; /** Told the session a message was written to. */ started: (sessionId: string) => void; /** Asked when the session is ready: true keeps it from opening. */ quiet?: () => boolean }) => {
    const said = call?.said
    // !flag sends feedback instead of starting a turn.
    const expectations = feedbackCommand(prompt, mentions)
    if (expectations !== undefined) {
      setFeedbackNotice("")
      if (!activeSessionId) throw new Error("Open the session that went wrong, then send !flag there.")
      if (!expectations) throw new Error("Tell us what you expected after !flag.")
      if (expectations.length > FEEDBACK_EXPECTATIONS_MAX) {
        throw new Error(`Keep feedback to ${FEEDBACK_EXPECTATIONS_MAX} characters or fewer.`)
      }
      await api.sendSessionFeedback(activeSessionId, expectations)
      setFeedbackNotice("Thanks for your feedback.")
      return
    }
    // !model, !harness and !help act on this session instead of starting a turn.
    const shared = Boolean(activeSession?.id === activeSessionId && activeSession?.sharedBy)
    const parsed = composerCommand(prompt, mentions, harnesses)
    const command = shared && parsed?.action !== "pin" ? undefined : parsed
    if (command) {
      await runComposerCommand(command)
      return
    }
    if (prompt) timing.sending()
    // A call kept after it ended has no prompt, and is a session of its own wherever the person is by then.
    if (!activeSessionId || (said?.length && !prompt)) {
      // A call kept without a prompt asks the agent for nothing, so it is saved even when no coding model can be
      // chosen. The server uses its own defaults for the session.
      const choose = () => draftSessionOptions(models, selectedModel, draft, composerDefaults, Boolean(account), modelError, preferenceCatalogStatus)
      let options: Partial<ReturnType<typeof choose>> = {}
      try { options = choose() } catch (error) { if (prompt) throw error }
      await openCreatedSession(async () => {
        const created = await api.createSession({
        ...(prompt && { prompt }), ...(said?.length && { talk: said }), mentions: incognito === "unpersonalized" ? undefined : mentions,
        ...options,
        ...(draftEffort ? { reasoningEffort: draftEffort } : {}),
        folderId: homeFolderId,
        ...(incognito && { incognito: true, unpersonalized: incognito === "unpersonalized" }),
        operationKey: `op-${crypto.randomUUID()}`,
      }, uploads)
        call?.started(created.session.id)
        return created
      },
      // This send may have waited for uploads. Don't open its session over a page the person has since moved to.
      () => !call?.quiet?.() && composerExits.current === composerVisit ? activeSessionIdRef.current : undefined, (detail) => {
        if (detail.runs.length) setRuns(detail.runs)
        // Spoken turns come before the prompt, so a session that opens with them is read in full instead.
        if (detail.events.length && !said?.length) {
          const session = { ...detail.session, status: "allocating" } satisfies Session
          newSession.current = { ...detail, session }
          setActiveSession(session)
          setTimeline(createSessionTimeline(detail.events).snapshot())
          setApprovals([])
        }
        setDraftChoice(undefined)
        setAppliedProfile(current => current === appliedProfile
          ? profileAfterDraftCreation(current, accountId, profiles, detail.session) : current)
        setHomeProject(undefined)
        setIncognito(undefined)
        setSessionChoice({ harnessId: detail.session.harnessId, modelId: detail.session.modelId })
        navigateSession(detail.session.id)
      // A kept call is not a message from the composer, so it neither cancels one nor is cancelled by one.
      }, call?.quiet ? { current: 0 } : creationGeneration)
      void refreshSessions().catch(() => {})
    } else {
      const sessionId = activeSessionId
      // The composer shows the message before this answers, and knows the recorded one by the run named here.
      let runId: string | undefined
      await submitSessionMessage(sessionId, async () => {
        const answer = await (shared ? api.sendMessage(sessionId, prompt)
          : api.sendMessage(sessionId, prompt, messageModel(initializedSessionSelection, activeSession?.isBotChat, selectedModel), mentions, uploads, undefined, pendingEffort))
        // A reply from someone asked in answers their notification, which is then read.
        if (activeSession?.askedIn) void notifications.refetch()
        // A repeated send is answered with the run it started the first time, whose message is already recorded.
        if (!answer.deduplicated) runId = answer.run?.id
        return answer
      })
      call?.started(sessionId)
      return { runId }
    }
  }

  // A message that names teammates asks them into this session. The server records it as a comment and starts no run,
  // and the comment reaches the conversation on the session's own event stream.
  const handleAskPeople = async (text: string, people: PersonMention[]) => {
    if (activeSessionId) await api.askPeople(activeSessionId, text, people)
  }
  // The owner takes an invitation back. The answer is who is still asked in.
  const handleRemoveAsk = async (userId: string) => {
    const sessionId = activeSessionId
    if (!sessionId) return
    const { asks } = await api.removeAsk(sessionId, userId)
    // Saved as the newest revision, so a snapshot asked for before the removal cannot put the person back.
    const saved = applySavedChange(() => activeSessionIdRef.current === sessionId, sessionRefreshRef, appliedSessionRevision, () => setAsks(asks))
    if (saved) void refreshAfterSessionChange(sessionId).catch(() => {})
  }
  // Someone asked in starts a session of their own from a comment. It opens in their own list, and the owner's is untouched.
  const handleFork = async (seq: number, operationKey: string) => {
    const sessionId = activeSessionId
    if (!sessionId) return
    const { session } = await api.forkFromComment(sessionId, seq, operationKey)
    void refreshSessions().catch(() => {})
    if (activeSessionIdRef.current === sessionId) navigateSession(session.id)
  }
  // People are asked into a person's own chat with the agent: not a teammate's session, an incognito chat or a bot's.
  const canAskPeople = Boolean(account && activeSession && activeSession.id === activeSessionId && !activeSession.sharedBy
    && !activeSession.incognito && !activeSession.botId && !activeSession.isBotChat && !activeSession.taskKey)

  // Asked again after an admin names a model or the gateway connection changes.
  const [speechRevision, setSpeechRevision] = React.useState(0)
  const speech = useSpeech(accountId, speechRevision)
  // However the account learns that a gateway was connected, what was loaded without one is stale: models and voices.
  const gatewayConnected = account?.gatewayConnected
  React.useEffect(() => {
    if (gatewayWasConnected.current === false && gatewayConnected) {
      setGatewayRevision(new Date().toISOString())
      setSpeechRevision(revision => revision + 1)
    }
    gatewayWasConnected.current = gatewayConnected
  }, [gatewayConnected])
  // The call lives here, above the page, so it carries over from Home into the session its first request starts.
  const opened = activeSession?.id === activeSessionId ? activeSession : null
  // A bot speaks for itself and a teammate's session belongs to its owner, so only Home and a person's own session can be spoken with.
  const canTalk = activeSessionId ? Boolean(opened && !opened.sharedBy && !opened.botId) : true
  const talk = useLatestHandlers(useTalk({
    sessionId: activeSessionId ?? undefined, timeline, needsApproval: opened?.status === "waiting_approval",
    busy: Boolean(activeOrQueuedRunId(runs, activeSessionId)),
    // The call ends when the person leaves for another page, so the microphone is never open without its controls
    // in view. An opened session that is still loading is not refused yet.
    allowed: activeTab === "sessions" && (!activeSessionId || !opened || canTalk),
    onSend: async (prompt, said) => {
      // A spoken request holds the composer's own send lock, so a typed one cannot start a second session beside it.
      const draft = composerDrafts.open(activeSessionId)
      if (draft.get().submitting) throw new Error("Another message is being sent. Say it again in a moment.")
      draft.update(() => ({ submitting: true }))
      try {
        let started: string | undefined
        await handleSubmitPrompt(prompt, undefined, undefined, { said, started: id => { started = id } })
        return started
      } finally {
        draft.update(() => ({ submitting: false }))
      }
    },
    // A call that asked for no work still becomes a session, so it can be read back. It opens if Home is still in view,
    // and never over another page, a newer call, or a typed message that is on its way to a session of its own.
    onKeep: async said => {
      let started: string | undefined
      // Asked once the session exists: by then a new call may be up, which the old one must not take the page from.
      const quiet = () => composerDrafts.open(activeSessionId).get().submitting || activeTab !== "sessions" || talkOn.current
      await handleSubmitPrompt("", undefined, undefined, { said, quiet, started: id => { started = id } })
      return started
    },
    onStop: async () => {
      // On Home nothing is running, and the voice must not say that it stopped something.
      if (!activeSessionId) throw new Error("Nothing is running.")
      await handleInterrupt()
    },
  }))
  const talkOn = React.useRef(false)
  React.useEffect(() => { talkOn.current = talk.on })
  // What is said in a call is not written out while the call is up. Its turns join the transcript when it is over.
  const shownTimeline = React.useMemo(() => !talk.on ? timeline : { ...timeline, items: timeline.items.filter(item =>
    !(item.kind === "message" && item.event.kind === "talk_turn" && talk.said.has(String(item.event.payload.id)))) }, [timeline, talk.on, talk.said])
  const listed = sessions.find(item => item.id === activeSession?.id)
  // One object until one of its sources changes, so what is drawn from the session is not drawn again on every render.
  const shownSession = React.useMemo(() => activeSession && listed ? {
    ...activeSession,
    // Only the sidebar response includes pull request summaries, and it is also the
    // live source for titles: agent renames update it without setting titleEdited.
    pullRequests: listed.pullRequests,
    title: listed.title,
    titleEdited: listed.titleEdited,
  } : activeSession, [activeSession, listed])
  const runQueueStates = timeline.runQueueStates
  const followUpRuns = React.useMemo(() => activeSessionId ? computeFollowUpRuns(runs, activeSessionId, runQueueStates) : undefined,
    [runs, activeSessionId, runQueueStates])
  const syncedListedRef = React.useRef<Session | undefined>(undefined)
  React.useEffect(() => {
    if (!activeSession || !listed) return
    // After a refresh that did not change this row it is the same object as before, so only a changed row counts as news.
    const changed = syncedListedRef.current !== listed
    syncedListedRef.current = listed
    const current = activeSession.goal
    const next = listed.goal
    // Two goals are told apart by their times, whichever arrived last. A goal on one side only is taken from a changed row.
    if (next && (current ? next.updatedAt > current.updatedAt : changed)) {
      setActiveSession(session => session && session.id === activeSession.id ? { ...session, goal: next } : session)
    } else if (changed && !next && current && current.state in goalStateLabel) {
      void refreshAfterSessionChange(activeSession.id)
    }
  }, [activeSession, listed])

  const handleGoalChange = React.useCallback((sessionId: string, goal: SessionGoal | null) => {
    setActiveSession(current => current && current.id === sessionId ? { ...current, goal } : current)
    setSessions(current => current.map(item =>
      item.id === sessionId ? { ...item, goal: goal && goal.state in goalStateLabel ? goal : undefined } : item,
    ))
  }, [])
  const unseen = useDesktopApp(sessions, activeTab === "sessions" ? activeSessionId : null, {
    newSession: () => navigateSession(null),
    showSessions: () => {
      setSessionsCollapsed(false)
      // A bot chat replaces the sessions pane with its bot's.
      const current = sessions.find(session => session.id === activeSessionId)
      if (botSession(current, personalSessions(sessions))) navigateSession(null)
      else if (activeTab !== "sessions") navigateSession(activeSessionId)
    },
  })
  const sessionAlert = sessionAlertMessage(sessionError, recentSessionsError)

  return (
    <SlackSessions.Provider value={slackSessions}><SlackNames.Provider value={slackNames}><UnseenSessions.Provider value={unseen}><div className="app">
      <AppSidebar
        account={account}
        collapsed={activeTab === "settings" ? settingsCollapsed : sessionsCollapsed}
        onToggle={() => (activeTab === "settings" ? setSettingsCollapsed : setSessionsCollapsed)(value => !value)}
        activeTab={activeTabId}
        onSelectTab={selectTab}
        onOpenSlackConnection={workspace => openConnection("slack", workspace && canManageWorkspaceApp(workspaceApps, "slack") ? true : undefined)}
        folders={folders}
        onOrganized={() => refreshSessions().catch(() => {})}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={selectSession}
        onOpenBotSession={(id, draft) => openBotSession(id, { draft })}
        onTogglePinSession={async (session) => {
          if (pinningSessionsRef.current.has(session.id)) return
          pinningSessionsRef.current.add(session.id)
          const pinned = !session.pinned
          // Optimistic: the list re-sorts immediately; the refresh settles the server state.
          setSessions(prev => prev.map(s => s.id === session.id ? { ...s, pinned } : s))
          try {
            await api.setSessionPinned(session.id, pinned)
            setSessionError("")
            await refreshSessions().catch(() => {})
          } catch (error) {
            setSessions(prev => prev.map(s => s.id === session.id ? { ...s, pinned: session.pinned } : s))
            setSessionError(error instanceof Error ? error.message : "Could not update this session.")
          } finally {
            pinningSessionsRef.current.delete(session.id)
          }
        }}
        onAcknowledgeSessions={async asking => {
          const reasons = new Map(asking.map(session => [session.id, session.needsYou]))
          // Optimistic, like pinning: the rows leave Needs you at once.
          setSessions(prev => prev.map(s => reasons.has(s.id) ? { ...s, needsYou: null } : s))
          const results = await Promise.allSettled(asking.map(session => api.editSession(session.id, { acknowledge: session.needsYou! })))
          const failed = new Set(asking.filter((_, index) => results[index].status === "rejected").map(session => session.id))
          if (failed.size) setSessions(prev => prev.map(s => failed.has(s.id) ? { ...s, needsYou: reasons.get(s.id) } : s))
          const error = results.find(result => result.status === "rejected")?.reason
          setSessionError(error ? error instanceof Error ? error.message : "Could not update this session." : "")
          await refreshSessions().catch(() => {})
        }}
        onMoveSessionToFolder={async (sessionId, folderId) => {
          try {
            await api.editSession(sessionId, { folderId })
            await refreshSessions()
          } catch (error) {
            setSessionError(error instanceof Error ? error.message : "Could not move this session.")
          }
        }}
        externalAction={boardAction}
        onExternalActionHandled={() => setBoardAction(undefined)}
        externalDeleting={boardDeleting}
        onExternalDeletingHandled={() => setBoardDeleting(undefined)}
        onDeleteSession={async (id) => {
          try {
            await api.deleteSession(id)
            composerDrafts.drop(id)
            if (activeSessionIdRef.current === id) navigateSession(null, { replace: true })
          } catch (error) {
            setSessionError(error instanceof Error ? error.message : "Could not delete this session.")
            return
          }
          await refreshSessions().catch(() => {})
        }}
      />
      <main className="main">
        <div className="mobile-menu">
          <MenuButton attention={sessions.some(needsYou)} unread={notifications.unread} />
        </div>
        {(modelError || sessionAlert || feedbackNotice || (activeTab === "sessions" && threadFailed)) && (
          <div className="app-alerts">
            {modelError && <div className="action-toast" role="alert">{modelError}{account?.personalGateway && <button onClick={() => openSettings("personal-credentials")}>Virtual key</button>}<button onClick={() => location.reload()}>Retry</button></div>}
            {feedbackNotice && <div className="action-toast" role="status">
              <span style={{ whiteSpace: "pre-line" }}>{feedbackNotice}</span>
              <button onClick={() => setFeedbackNotice("")}>Dismiss</button>
            </div>}
            {activeTab === "sessions" && threadFailed && <div className="action-toast" role="alert">
              Couldn’t load the Slack thread. <button onClick={retryThread}>Retry</button>
            </div>}
            {sessionAlert && <div className="action-toast" role="alert">{sessionAlert}<button onClick={() => sessionError ? setSessionError("") : setRecentSessionsError("")}>Dismiss</button></div>}
          </div>
        )}
        {/* Opening settings or connecting a tool must not discard the draft or its undo history. */}
        {activeTab === "sessions" && activeSessionId && sessionLoadError && (
          <div className="loading-session" role="alert">{sessionLoadError} <button onClick={() => setSessionLoadAttempt(n => n + 1)}>Retry</button></div>
        )}
        {activeTab === "sessions" && activeSessionId && !sessionLoadError && activeSession?.id !== activeSessionId && (
          <SessionOpening />
        )}
        {(activeSession?.id ?? null) === activeSessionId &&
        <React.Activity mode={activeTab === "sessions" ? "visible" : "hidden"}>
          <React.Suspense fallback={<SessionOpening />}>
          <AppSessionView
            key={activeSessionId}
            composerDraft={composerDrafts.open(activeSessionId)}
            slackChannelName={channelName}
            slackDestination={slackDestination}
            slackReplies={repliesShared}
            session={shownSession}
            sessions={sessions}
            timeline={shownTimeline}
            approvals={approvals}
            harnesses={harnesses}
            models={models}
            modelsLoading={modelsLoading || awaitingPersonalDefault}
            selectedHarness={selectedHarness}
            selectedModel={selectedModel}
            profiles={profiles}
            appliedProfileName={appliedProfile?.accountId === accountId && appliedProfile?.sessionId === activeSessionId
              ? appliedProfile.name : undefined}
            defaultProfileName={account?.sessionPreference?.kind === "profile" ? account.sessionPreference.id : undefined}
            onApplyProfile={applyProfile}
            onSaveProfile={async (name, profile) => {
              onProfilesChange((await api.createProfile(name, profile)).profiles)
              if (activeSessionIdRef.current === activeSessionId) setAppliedProfile({ accountId, sessionId: activeSessionId, name })
            }}
            queued={runs.some(r => r.sessionId === activeSessionId && (r.status === "queued" || r.status === "running") && !r.finishedAt)}
            activeRunId={activeOrQueuedRunId(runs, activeSessionId)}
            queuesFollowUps={queuesFollowUps}
            yoloAllowed={yoloAllowed}
            // The desktop app does not grant the microphone yet, so it offers no speech.
            talk={canTalk && !desktop ? talk : undefined}
            speech={desktop ? noSpeech : speech}
            accountId={accountId}
            canManageGateway={account?.permissions ? account.permissions.includes("gateway.manage") : account?.role === "admin"}
            followUpRuns={followUpRuns}
            runningRunId={interruptibleRunId(runs, activeSessionId)}
            compactionStartedAt={activeSessionId ? selectCompactionStartedAt(timeline, activeSessionId) : undefined}
            streamState={streamState}
            onReconnectStream={() => { transcriptRef.current?.reconnect(); retryThread() }}
            onSelectSession={(id, approvalId) => { navigateSession(id, { approvalId }); void refreshSessions().catch(() => {}) }}
            onViewBots={() => selectTab("bots")}
            onOpenMenu={openMobileMenu}
            onOpenOutcome={outcomeId => navigate({ tab: "bots", outcomeId })}
            onOpenAutomations={() => selectTab("automations")}
            pendingSkill={pendingSkill}
            initialApprovalId={route.tab === "sessions" && approvalTarget?.sessionId === activeSessionId ? approvalTarget?.id : undefined}
            openOn={route.tab === "sessions" && commentTarget?.sessionId === activeSessionId ? commentTarget : undefined}
            asks={asks} onRemoveAsk={canAskPeople ? handleRemoveAsk : undefined}
            onFork={activeSession?.id === activeSessionId && activeSession?.askedIn ? handleFork : undefined}
            onSkillInserted={() => setPendingSkillState(null)}
            mentionsEnabled={Boolean(account?.skillsEnabled && !activeSession?.sharedBy && (activeSession ? takesSkills(activeSession) : Boolean(activeSessionId) || incognito !== "unpersonalized"))}
            onOpenSlackSettings={openSlackSettings}
            isAdmin={account?.role === "admin"}
            onOpenGatewaySettings={() => openSettings("gateway")}
            allowToolChoice={account?.gatewaySignIn}
            onManageRepositories={openGitHubSettings}
            onChangeHarness={setSelectedHarness}
            onChangeModel={setSelectedModel}
            selectedEffort={selectedEffort}
            onChangeEffort={setSelectedEffort}
            homeFolders={folders}
            homeFolderId={homeFolderId ?? null}
            onChangeHomeFolder={setHomeProject}
            incognito={incognito}
            onChangeIncognito={setIncognito}
            onSubmitPrompt={handleSubmitPrompt}
            onAskPeople={canAskPeople ? handleAskPeople : undefined}
            onQueueSession={async (prompt, from) => {
              // The follow-up keeps everything chosen for the session it came from, its privacy above all.
              await api.createSession({
                prompt, harnessId: from.harnessId, modelId: from.modelId, blueprintId: from.blueprintId, folderId: from.folderId,
                ...(from.reasoningEffort && { reasoningEffort: from.reasoningEffort }),
                ...(from.incognito && { incognito: true, unpersonalized: from.unpersonalized === true }),
                operationKey: `op-${crypto.randomUUID()}`,
              })
              // The session exists by now, so a failed list refresh must not read as a failed start.
              void refreshSessions().catch(() => {})
            }}
            hasRuns={runs.some(run => run.sessionId === activeSessionId)}
            onStartBacklog={async draft => {
              if (activeSessionId) await submitSessionMessage(activeSessionId, () =>
                // As for a message: a session shown before its metadata names no model the person did not pick.
                startBacklogTask(activeSessionId, draft, messageModel(initializedSessionSelection, activeSession?.isBotChat, selectedModel), pendingEffort))
            }}
            onInterrupt={handleInterrupt}
            onCheckpoint={async () => {
              if (!activeSessionId) return
              try {
                await api.checkpointSession(activeSessionId)
              } catch {
                setSessionError("Could not pause this session. Stop any active work and close Computer in other tabs.")
                return
              }
              await refreshAfterSessionChange(activeSessionId)
              await refreshSessions()
            }}
            onSwitchHarness={async (harnessId) => {
              await switchSessionHarness(harnessId)
            }}
            onDecideApproval={async (approvalId, approved, always) => {
              await api.decideApproval(approvalId, approved, always)
              dismissApproval(approvalId)
            }}
            onGoalChange={goal => activeSessionId && handleGoalChange(activeSessionId, goal ?? null)}
            onTranscriptDrawn={transcriptDrawn}
            onSendNow={queuesFollowUps && !activeSession?.sharedBy ? async (activeRunId, queuedRunId) => {
              if (!activeSessionId) return
              try {
                await api.sendNow(activeSessionId, activeRunId, queuedRunId)
              } catch {
                if (activeSessionIdRef.current === activeSessionId) setSessionError("Couldn’t send the queued message now.")
              }
            } : undefined}
          />
          </React.Suspense>
        </React.Activity>}
        <React.Suspense fallback={<p role="status">Loading…</p>}>
        <NavTabView route={route} views={{
        // The session stays mounted above while another tab is open, so it keeps its draft.
        sessions: () => null,
        board: route => (
          <KanbanBoard
            sessions={sessions}
            folders={folders}
            harnesses={harnesses}
            models={models}
            defaults={composerDefaults}
            modelsLoading={modelsLoading}
            personalDefaultStatus={personalDefaultStatus}
            modelError={modelError}
            signedIn={Boolean(account)}
            scope={boardScope}
            onDock={() => {
              // Dock means "back to the docked list", so a previously collapsed pane reopens with it.
              setSessionsCollapsed(false)
              selectSession(activeSessionId)
            }}
            onNewSession={() => {
              setSessionsCollapsed(false)
              selectSession(null)
            }}
            onSelectScope={selectBoardScope}
            search={route.q}
            harnessFilter={route.harnessId}
            onSearchChange={q => navigate({ ...route, q }, { replace: true })}
            onHarnessFilterChange={harnessId => navigate({ ...route, harnessId })}
            onClearFilters={() => navigate({ ...route, q: "", harnessId: null }, { replace: !route.harnessId })}
            onOpenSession={(id) => {
              navigateSession(id)
              void refreshSessions().catch(() => {})
            }}
            onOrganized={() => refreshSessions().catch(() => {})}
            onFolderCreated={folder => {
              setFolders(current => current.some(item => item.id === folder.id) ? current : [...current, folder])
              void refreshSessions().catch(() => {})
            }}
            onAction={setBoardAction}
            onDeleteSession={setBoardDeleting}
          />
        ),
        automations: route => <AutomationsPage route={route} navigate={navigate} sessions={sessions}
          harnesses={harnesses} models={models} defaults={defaults} accountId={account?.id} ownerName={account?.name}
          onOpenSession={id => {
            navigateSession(id)
            void refreshSessions().catch(() => {})
          }}
          onRunStarted={() => void refreshSessions().catch(() => {})} />,
        notifications: () => <NotificationsPage notifications={notifications} onOpenSession={({ sessionId, eventSeq }) => navigateSession(sessionId, { eventSeq })} />,
        artifacts: route => <ArtifactLibrary route={route} navigate={navigate} />,
        customizations: route => (
          <Customizations section={route.section} hasAccount={Boolean(account)} skillsEnabled={account?.skillsEnabled}
            gateway={account?.gatewayConnected === undefined ? undefined : {
              connected: account.gatewayConnected,
              ...(canManageGateway && { settingsUrl: appRouteUrl({ tab: "settings", section: "gateway" }) }),
              // Only accounts mode keeps the gateway connection in Settings; elsewhere it is deployment configuration.
              ...(canManageGateway && account.mode === "accounts" && {
                connect: <GatewayConnect signedInWithSso={account.signIn === "sso"} onSave={applyGatewaySettings} />,
              }),
            }}>
            {/* A section that is still loading leaves the list of sections in place. */}
            <React.Suspense fallback={<div className="management-panel"><div className="panel-content"><p role="status">Loading…</p></div></div>}>
            {route.section === "knowledge" && account && <KnowledgePanel key={account.id} query={route.q}
              onQueryChange={q => navigate({ ...route, q }, { replace: true })}
              isAdmin={account.role === "admin"}
              skips={account.knowledgeSkips ?? undefined}
              onSkip={async change => onAccountChange(await api.saveKnowledgeSkip(account.directoryId ?? account.subject ?? account.id, change))}
              alwaysOn={account.responsePreference}
              onAlwaysOn={async text => onAccountChange(await api.saveResponsePreference(account.directoryId ?? account.subject ?? account.id, text))}
              onOpenGatewaySettings={() => openSettings("gateway")} />}
            {route.section === "skills" && (account?.skillsEnabled
              ? <SkillsPanel onUse={addSkill} hubUrl={account.skillsHubUrl} query={route.q} skillName={route.skillName}
                  onQueryChange={q => navigate({ ...route, q }, { replace: true })}
                  onPreviewChange={skillName => navigate({ ...route, skillName, q: skillName ? "" : lastSkillQuery.current })} />
              : <div className="management-panel skills-panel"><div className="panel-content">
                  <PanelHeader title="Skills" />
                  <EmptyState title="Skills unavailable" description="Skills aren’t enabled for this account." />
                </div></div>)}
            {route.section === "agents" && <AgentsPanel key={account?.id} query={route.q}
              onQueryChange={q => navigate({ ...route, q }, { replace: true })} />}
            {route.section === "mcp" && <ConnectorsPanel query={route.q}
              onQueryChange={q => navigate({ ...route, q }, { replace: true })} />}
            </React.Suspense>
          </Customizations>
        ),
        bots: route => route.outcomeId ? (
          <OutcomeDetailPanel
            id={route.outcomeId}
            onBack={() => navigate({ ...route, outcomeId: null })}
            onOpenSession={(id) => {
              navigateSession(id)
              void refreshSessions().catch(() => {})
            }}
          />
        ) : (
          <BotsHome accountId={accountId} sessions={sessions} toolsEnabled={account?.skillsEnabled} onOpenSession={openBotSession} />
        ),
        settings: route => account && (
          <React.Suspense fallback={<p role="status">Loading settings…</p>}>
            <Settings account={account} onAccountChange={onAccountChange} section={route.section} peopleTab={route.peopleTab} onSelectSection={openSettings}
              onReplaceSection={replaceSettingsSection}
              connections={route.section === "connections" && <React.Suspense fallback={<p role="status">Loading connections…</p>}><Connections provider={route.provider} workspace={route.workspace}
                workspaceApps={workspaceApps} allowOnePassword={account.mode === "accounts" || account.mode === "litellm" || account.mode === "proxy"}
                allowToolChoice={account.gatewaySignIn} onSelect={openConnection}
                githubReturn={githubReturn} onGitHubReturnHandled={() => setGitHubReturn(current => current.error ? { ...current, error: null } : current)}
                gitLabReturn={gitLabReturn} slackError={slackError} onSlackReturnHandled={clearSlackError} /></React.Suspense>}
              harnesses={harnesses} defaults={defaults}
              defaultLoading={modelsLoading || (!harnessCatalog && !harnessCatalogFailed) || awaitingPersonalProfile}
              defaultError={harnessCatalogFailed}
              models={models} modelsError={modelError} modelLoadFailed={modelLoadFailed}
              profiles={profiles} profileError={profileError} onProfilesChange={onProfilesChange} onRetryProfiles={refreshProfiles}
              onCatalogChange={refreshHarnessCatalog}
              onOpenSession={(id) => {
                navigateSession(id)
                void refreshSessions().catch(() => {})
              }}
              onModelsChange={async () => {
                // A load still in flight holds the list from before this change, so it is ignored.
                const reload = ++modelReloads.current
                try {
                  const sorted = sortModels((await api.models(true)).models)
                  if (reload !== modelReloads.current) return
                  setModels(sorted)
                  setModelLoadFailed(false)
                  setModelError(accountId && !sorted.length ? NO_MODELS : "")
                } catch (error) {
                  // The startup load was set aside above, so this reload has to settle the state itself.
                  if (reload !== modelReloads.current) return
                  setModelLoadFailed(true)
                  setModelError(error instanceof Error ? error.message : String(error))
                } finally {
                  if (reload === modelReloads.current) setModelsLoading(false)
                }
              }}
              onSpeechChange={() => setSpeechRevision(revision => revision + 1)}
              onGatewayChange={applyGatewaySettings}
              collapsed={settingsCollapsed} />
          </React.Suspense>
        ),
        }} />
        </React.Suspense>
      </main>
    </div></UnseenSessions.Provider></SlackNames.Provider></SlackSessions.Provider>
  )
}

function Root({ initialSlack, initialDesktop, initialMcp }: {
  initialMcp: ReturnType<typeof readMcpRequest>
  initialSlack: ReturnType<typeof readSlackReturn>; initialDesktop: ReturnType<typeof readDesktopRequest>
}) {
  React.useLayoutEffect(initializeAppearance, [])
  const [slack, setSlack] = React.useState(initialSlack)
  const [desktopRequest, setDesktopRequest] = React.useState(initialDesktop)
  const [mcpRequest, setMcpRequest] = React.useState(initialMcp)
  return <GatewaySignIn>{(account, update) => {
    if (mcpRequest) return <McpConsentPage {...mcpRequest} account={account?.email || account?.name} onDone={() => setMcpRequest(null)} />
    if (desktopRequest) return <DesktopSignIn {...desktopRequest} account={account?.email || account?.name} onDone={() => setDesktopRequest(null)} />
    if (!slack) return <AccountQueries><App account={account} onAccountChange={update} /></AccountQueries>
    const props = { token: slack.token, account: account?.email || account?.name, onDone: () => setSlack(null) }
    return slack.signIn ? <SlackSignIn {...props} surface={slack.surface} /> : <SlackProfileLink {...props} allowToolChoice={account?.gatewaySignIn} />
  }}</GatewaySignIn>
}

let chunkReloadPending = false
const chunkReloadDeps: ChunkReloadDeps = {
  storage: {
    getItem: key => window.sessionStorage.getItem(key),
    setItem: (key, value) => window.sessionStorage.setItem(key, value),
  },
  reload: () => {
    chunkReloadPending = true
    window.location.reload()
  },
  now: Date.now,
  href: () => window.location.href,
  build: import.meta.url,
}
installChunkReloadHandlers(window, chunkReloadDeps)
warmMarkdownIn(window)
installPressFeedback(window)
startTiming()

// Opening a Slack link over an existing home tab changes only the fragment.
// Run the same session check as a new tab, including SSO for expired grants.
window.addEventListener("hashchange", () => {
  if (parseSlackReturn(location.hash.slice(1))) location.reload()
})

// A session link needs the transcript, so its code is requested before the app first draws, not after.
if (location.pathname.startsWith("/sessions/")) void loadTranscript().catch(() => {})

const slackFragment = location.hash.slice(1)
const slackReturn = readSlackReturn(slackFragment)
// The private token must not stay in the address bar.
if (parseSlackReturn(slackFragment)) history.replaceState(history.state, "", location.pathname + location.search)

const desktopRequest = readDesktopRequest(location)
const mcpRequest = readMcpRequest(location)
if (location.pathname === DESKTOP_SIGN_IN_PATH) history.replaceState(history.state, "", "/")
if (desktop) document.documentElement.dataset.desktop = desktop.platform

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary onError={error => chunkReloadPending || (isChunkLoadError(error) && reloadOnceOnChunkError(chunkReloadDeps))}>
    {/* Search fields live in the URL. A deferred route update would drop letters typed before it renders. */}
    <BrowserRouter useTransitions={false}>
      <Root initialSlack={slackReturn} initialDesktop={desktopRequest} initialMcp={mcpRequest} />
    </BrowserRouter>
  </ErrorBoundary>,
)
