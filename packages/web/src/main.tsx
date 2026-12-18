import React from "react"
import { createRoot } from "react-dom/client"
import { FEEDBACK_EXPECTATIONS_MAX, feedbackCommand } from "@moyai/shared"
import type { Approval, HarnessEntry, Run, Session, SessionFolder, SessionEvent, Mention, SkillRef } from "@moyai/shared"
import "@/theme.css"
import "./style.css"
import { initializeAppearance } from "./appearance"
import { GatewaySignIn, type AccountUpdate, type GatewayAccount } from "./components/GatewaySignIn"
import { SlackProfileLink, SlackSignIn } from "./components/SlackProfileLink"
import { SlackSessions, useSlackSessions, useSlackThread } from "./components/SlackThread"
import { Sidebar, type NavTab } from "./components/Sidebar"
import { KanbanBoard } from "./components/KanbanBoard"
import type { BoardScope } from "./components/kanbanState"
import type { OrganizationAction } from "./components/SessionHistory"
import type { SettingsSection } from "./components/Settings"
import { MoyaiBrand, SidebarToggle } from "./brand"
import { SkillsPanel } from "./components/Skills"
import { SessionOpening } from "./components/SessionOpening"
import { SessionView } from "./components/SessionView"
import { activeOrQueuedRunId } from "./components/composerState"
import { createSessionTimeline, selectCompactionStartedAt } from "./components/sessionTimeline"
import {
  AutomationsPanel,
  BotsPanel,
  IntegrationsPanel,
} from "./components/Panels"
import { ApiError, api, subscribeSessionEvents, subscribeSessions, type ModelItem, type SessionDefaults, type StreamState } from "./v2-api"
import {
  applySessionRevision, applySubmittedRun, coalesceSessionRefresh, initializeSessionChoice, interruptibleRunId, isTerminalRunEvent,
  openCreatedSession, openSessionTranscript, recordInterruptedRun, SessionTranscriptCache, sessionStatusSettled,
  settleFinishedRun, settleSessionSnapshot, settleSessionStatus, type FinishedRunSettlement,
} from "./sessionTranscript"
import { buildSessionUrl, parseSessionId, parseSlackReturn, readSlackReturn } from "./sessionRoute"
import { computeFollowUpRuns } from "./sessionQueue"
import { draftSessionOptions, modelForHarness, resolveDraftChoice, retainEnabledDraftChoice, selectDraftDefaults, selectDraftHarness, sortModels } from "./modelSelection"
import { createCatalogRefresher } from "./catalogRefresh"
import { runStartupFetches } from "./startup"
import { refreshRecentSessions, refreshSessionDetailAndList, sessionAlertMessage } from "./sessionAlerts"
import { ErrorBoundary } from "./components/ErrorBoundary"
import { installChunkReloadHandlers, isChunkLoadError, reloadOnceOnChunkError, type ChunkReloadDeps } from "./chunkReload"
import { composerCommand, composerCommandHelp, findHarness, type ComposerCommand } from "./composerCommands"

const Settings = React.lazy(() => import("./components/Settings"))
const emptyTimeline = createSessionTimeline().snapshot()
const initialDefaults = { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" }

function App({ account, onAccountChange }: {
  account?: GatewayAccount; onAccountChange: AccountUpdate
}) {
  const [githubReturn, setGitHubReturn] = React.useState(() => {
    const params = new URLSearchParams(window.location.search)
    return { result: params.get("github"), error: params.get("github_error") }
  })
  const [automationTrigger, setAutomationTrigger] = React.useState<"slack" | "webhook" | undefined>()
  const [sessionsCollapsed, setSessionsCollapsed] = React.useState(false)
  const [boardCollapsed, setBoardCollapsed] = React.useState(false)
  const [settingsCollapsed, setSettingsCollapsed] = React.useState(false)
  const [boardScope, setBoardScope] = React.useState<BoardScope>({ kind: "view", view: "all" })
  const [boardAction, setBoardAction] = React.useState<OrganizationAction>()
  const [boardDeleting, setBoardDeleting] = React.useState<Session>()
  const [mobileOpen, setMobileOpen] = React.useState(false)
  const slackReturn = React.useMemo(() => {
    const params = new URLSearchParams(window.location.search)
    return account?.role === "admin" && (params.has("slack") || params.has("slack_error"))
  }, [account])
  const [activeTab, setActiveTab] = React.useState<NavTab>(() =>
    githubReturn.result || githubReturn.error || slackReturn ? "settings" : "sessions")
  const [settingsSection, setSettingsSection] = React.useState<SettingsSection>(() =>
    githubReturn.result || githubReturn.error ? "github" : slackReturn ? "slack" : "profile")
  React.useEffect(() => {
    const url = new URL(window.location.href)
    if (!url.searchParams.has("github") && !url.searchParams.has("github_error")) return
    url.searchParams.delete("github")
    url.searchParams.delete("github_error")
    window.history.replaceState(window.history.state, "", url)
  }, [])
  const [folders, setFolders] = React.useState<SessionFolder[]>([])
  const [sessions, setSessions] = React.useState<Session[]>([])
  // Navigating away also discards any skill waiting for this chat's editor.
  const [{ id: activeSessionId, pendingSkill }, setChatState] = React.useState<{
    id: string | null
    pendingSkill?: SkillRef
  }>(() => ({ id: parseSessionId(window.location.pathname) }))
  const activeSessionIdRef = React.useRef(activeSessionId)
  const creationGeneration = React.useRef(0)
  const setChat = React.useCallback((chat: { id: string | null; pendingSkill?: SkillRef }) => {
    if (activeSessionIdRef.current !== chat.id) creationGeneration.current++
    activeSessionIdRef.current = chat.id
    setChatState(chat)
  }, [])
  const pendingSkillRef = React.useRef(pendingSkill)
  pendingSkillRef.current = pendingSkill
  const navigateSession = React.useCallback((
    id: string | null,
    options?: { replace?: boolean; pendingSkill?: SkillRef },
  ) => {
    setChat(options?.pendingSkill ? { id, pendingSkill: options.pendingSkill } : { id })
    const nextUrl = buildSessionUrl(window.location.href, id)
    if (!nextUrl) return
    if (options?.replace) {
      window.history.replaceState(window.history.state, "", nextUrl)
    } else {
      window.history.pushState(window.history.state, "", nextUrl)
    }
  }, [setChat])
  const [activeSession, setActiveSession] = React.useState<Session | null>(null)
  const newSession = React.useRef<{ session: Session; events: SessionEvent[]; runs: Run[]; approvals: Approval[] } | null>(null)
  const addSkill = (skill: SkillRef) => {
    const selected = activeSession?.id === activeSessionId ? activeSession : sessions.find(s => s.id === activeSessionId)
    const targetId = selected ? (selected.botId && !selected.botPersonalTools ? null : selected.id) : (sessionLoadError ? null : activeSessionId)
    navigateSession(targetId, { pendingSkill: skill })
    setActiveTab("sessions")
  }
  React.useEffect(() => {
    if (pendingSkill && activeSession?.id === activeSessionId && activeSession.botId && !activeSession.botPersonalTools) {
      navigateSession(null, { pendingSkill })
    }
  }, [pendingSkill, activeSession, activeSessionId, navigateSession])
  const [timeline, setTimeline] = React.useState(emptyTimeline)
  const [runs, setRuns] = React.useState<Run[]>([])
  const runsRef = React.useRef(runs)
  runsRef.current = runs
  const [approvals, setApprovals] = React.useState<Approval[]>([])
  const [streamState, setStreamState] = React.useState<StreamState>("open")
  const transcriptRef = React.useRef<ReturnType<typeof openSessionTranscript> | null>(null)
  const slackSessions = useSlackSessions(sessions, activeSessionId)
  const { project, changed, failed: threadFailed, retry: retryThread } = useSlackThread(
    activeSessionId, Boolean(activeSessionId && slackSessions.has(activeSessionId)),
  )
  // A session refresh started before a decision may still list it as pending.
  const decidedApprovals = React.useRef(new Set<string>())
  const dismissApproval = React.useCallback((id: string) => {
    decidedApprovals.current.add(id)
    setApprovals(current => current.filter(a => a.id !== id))
  }, [])
  const [harnesses, setHarnesses] = React.useState<HarnessEntry[]>([])
  // Undefined until /api/harnesses reports the capability; stays undefined when
  // the catalog fails or an older server omits the field, so the composer
  // submits and lets the server decide instead of silently refusing.
  const [queuesFollowUps, setQueuesFollowUps] = React.useState<boolean | undefined>(undefined)
  const [models, setModels] = React.useState<ModelItem[]>([])
  const [gatewayRevision, setGatewayRevision] = React.useState<string | null>(null)

  const [defaults, setDefaults] = React.useState<SessionDefaults>()
  const [draftChoice, setDraftChoice] = React.useState<Partial<SessionDefaults>>()
  const refreshHarnessCatalog = React.useMemo(() => createCatalogRefresher(api.harnesses, result => {
    setHarnesses(result.harnesses)
    setQueuesFollowUps(typeof result.queuesFollowUps === "boolean" ? result.queuesFollowUps : undefined)
    setDefaults(result.defaults)
    setDraftChoice(choice => retainEnabledDraftChoice(result.harnesses, choice))
  }), [])
  const [sessionChoice, setSessionChoice] = React.useState<SessionDefaults>(initialDefaults)
  // A new session starts on the model this person last picked, while their gateway still offers it.
  const draft = resolveDraftChoice(models, draftChoice, account?.preferredModelId)
  const { harnessId: selectedHarness, modelId: selectedModel } = activeSessionId
    ? sessionChoice : selectDraftDefaults(models, defaults ?? initialDefaults, draft)
  const accountId = account?.id
  const transcriptCache = React.useMemo(() => new SessionTranscriptCache(), [accountId])
  const [sessionError, setSessionError] = React.useState("")
  const pinningSessionsRef = React.useRef(new Set<string>())
  const [feedbackNotice, setFeedbackNotice] = React.useState("")
  const [sessionLoadError, setSessionLoadError] = React.useState("")
  const [sessionLoadAttempt, setSessionLoadAttempt] = React.useState(0)
  const [recentSessionsError, setRecentSessionsError] = React.useState("")
  const recentSessionsGeneration = React.useRef(0)
  const [modelError, setModelError] = React.useState("")
  const [modelsLoading, setModelsLoading] = React.useState(true)
  const modelFor = (harness: string) => modelForHarness(models, harness)
  const setSelectedHarness = (harness: string) => {
    if (activeSessionId) setSessionChoice({ harnessId: harness, modelId: modelFor(harness) ?? selectedModel })
    else setDraftChoice(selectDraftHarness(models, harness, draft))
  }
  const setSelectedModel = (modelId: string) => {
    if (activeSessionId) setSessionChoice({ harnessId: selectedHarness, modelId })
    // The pick is also this person's starting model for new web and Slack sessions.
    setDraftChoice(current => ({ ...current, modelId }))
    if (!account) return
    onAccountChange({ preferredModelId: modelId })
    api.saveModelPreference(account.directoryId ?? account.subject ?? account.id, modelId)
      .catch(() => setSessionError("Couldn’t save your model choice for future sessions."))
  }
  const closeMobileSidebar = React.useCallback(() => setMobileOpen(false), [])

  React.useEffect(() => {
    const desktop = window.matchMedia("(min-width: 721px)")
    const handleResize = () => { if (desktop.matches) setMobileOpen(false) }
    desktop.addEventListener("change", handleResize)
    return () => desktop.removeEventListener("change", handleResize)
  }, [])

  React.useEffect(() => {
    if (activeTab !== "sessions") document.title = `${activeTab[0].toUpperCase()}${activeTab.slice(1)} · Moyai`
  }, [activeTab])

  const sessionRefreshRef = React.useRef(0)
  const appliedSessionRevision = React.useRef(0)
  const initializedSessionSelection = React.useRef<string | null>(null)
  // Runs the stream reported finished, kept until a later-issued refresh
  // acknowledges them or the session view resets. Every snapshot funnels
  // through here so no fetch path can apply one unsettled.
  const settledRuns = React.useRef(new Map<string, FinishedRunSettlement>())
  const applySessionState = React.useCallback((fresh: { session: Session; runs: Run[]; approvals: Approval[] }, revision = 0) => {
    const detail = settleSessionSnapshot(fresh, settledRuns.current, revision)
    setActiveSession(detail.session)
    initializeSessionChoice(initializedSessionSelection, detail.session, setSessionChoice)
    setRuns(detail.runs)
    setApprovals(detail.approvals.filter(a => !decidedApprovals.current.has(a.id)))
    return detail
  }, [])

  React.useEffect(() => {
    if (!activeSessionIdRef.current) return
    const canonical = buildSessionUrl(window.location.href, activeSessionIdRef.current)
    if (canonical) window.history.replaceState(window.history.state, "", canonical)
  }, [])

  React.useEffect(() => {
    const onPopState = () => {
      setChat({ id: parseSessionId(window.location.pathname) })
      setActiveTab("sessions")
      setMobileOpen(false)
    }
    window.addEventListener("popstate", onPopState)
    return () => window.removeEventListener("popstate", onPopState)
  }, [setChat])

  const selectTab = (tab: NavTab) => {
    setMobileOpen(false)
    setActiveTab(tab)
  }

  const selectSession = (id: string | null) => {
    navigateSession(id)
    setMobileOpen(false)
  }

  function openSettings(section: SettingsSection) {
    setSettingsSection(section)
    selectTab("settings")
  }
  const openSlackSettings = account?.role === "admin" ? () => openSettings("slack") : undefined
  const openGitHubSettings = () => openSettings("github")

  const lastAppliedSessionsGeneration = React.useRef(0)
  const onSessionsAppliedRef = React.useRef<(() => void) | null>(null)

  const refreshSessions = React.useCallback(
    (accept: () => boolean = () => true) =>
      refreshRecentSessions(
        () => api.listSessions(),
        recentSessionsGeneration,
        accept,
        (nextSessions, nextFolders) => {
          setFolders(nextFolders)
          lastAppliedSessionsGeneration.current = recentSessionsGeneration.current
          setSessions(nextSessions)
          onSessionsAppliedRef.current?.()
        },
        setRecentSessionsError,
      ),
    [],
  )

  React.useEffect(() => {
    let cancelled = false
    setModelError("")
    setModelsLoading(true)
    const failed = (error: unknown) => {
      if (!cancelled) setModelError(error instanceof Error ? error.message : String(error))
    }
    const catalog = Promise.all([
      refreshHarnessCatalog(() => !cancelled).catch(failed),
      api.models().then((r) => {
        if (cancelled) return
        setModelsLoading(false)
        const sorted = sortModels(r.models)
        setModels(sorted)
        if (accountId && !sorted.length) {
          setModelError("No models are available. Ask an admin to check the AI Gateway settings.")
        }
      }),
    ])
    void runStartupFetches(
      catalog,
      refreshSessions(() => !cancelled),
      (error) => {
        if (cancelled) return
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
    const syncSessionsFromStream = () => {
      if (cancelled) return
      clearRetry()
      const requiredGeneration = recentSessionsGeneration.current + 1
      void refreshSessions(() => !cancelled).then(
        () => {
          if (lastAppliedSessionsGeneration.current < requiredGeneration) {
            scheduleRetry(requiredGeneration)
          }
        },
        (error) => {
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return
          scheduleRetry(requiredGeneration)
        },
      )
    }
    const unsubscribeSessions = typeof EventSource === "undefined"
      ? undefined
      : subscribeSessions(syncSessionsFromStream)
    return () => {
      cancelled = true
      onSessionsAppliedRef.current = null
      clearRetry()
      unsubscribeSessions?.()
    }
  }, [refreshSessions, refreshHarnessCatalog, accountId, gatewayRevision])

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
      setStreamState("open")
      return
    }
    setSessionError("")
    setStreamState("connecting")
    let cancelled = false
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
      () => refreshSessions().catch(() => {}),
    ), () => cancelled)

    const initial = newSession.current
    newSession.current = null
    const transcript = openSessionTranscript({
      id: activeSessionId,
      cache: transcriptCache,
      initial: initial?.session.id === activeSessionId ? initial : undefined,
      revision: { issued: sessionRefreshRef, applied: appliedSessionRevision },
      getSession: api.getSession,
      subscribe: subscribeSessionEvents,
      requestFrame: (callback) => requestAnimationFrame(callback),
      cancelFrame: (handle) => cancelAnimationFrame(handle),
      onLoaded: (detail) => {
        setSessionLoadError("")
        applySessionState(detail)
      },
      onMissingRuns: () => { void syncSession() },
      onTimeline: setTimeline,
      onEvent: (evt) => {
        changed(evt)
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
        if (error instanceof ApiError && (error.status === 403 || error.status === 404 || error.status === 410)) {
          setSessionError(error.message)
          navigateSession(null, { replace: true, pendingSkill: pendingSkillRef.current })
        } else {
          setSessionLoadError(error.message)
        }
        void refreshSessions().catch(() => {})
      },
    })
    transcriptRef.current = transcript

    return () => {
      cancelled = true
      clearTimeout(terminalRetryTimer)
      transcriptRef.current = null
      transcript.close()
    }
  }, [activeSessionId, sessionLoadAttempt, applySessionState, dismissApproval, navigateSession, refreshSessions, transcriptCache, changed])

  React.useEffect(() => {
    transcriptRef.current?.present(project)
  }, [activeSessionId, sessionLoadAttempt, transcriptCache, project])

  const harnessName = (id: string) => harnesses.find(h => h.id === id)?.name ?? id

  const resolveCommandModel = (wanted: string) => {
    if (!models.length) {
      throw new Error(modelsLoading
        ? "The model catalog is still loading — try again in a moment."
        : "No models are available — reload the page or check the gateway connection.")
    }
    const match = models.find(m => m.id.toLowerCase() === wanted.toLowerCase())
      ?? models.find(m => m.id.toLowerCase().split("/").at(-1) === wanted.toLowerCase())
    if (!match) throw new Error(`Couldn’t find model “${wanted}” in your catalog. Pick one from the Model dropdown.`)
    return match.id
  }

  // Executes a !model / !agent / !help composer command instead of starting a turn.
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
    const current = activeSessionId
      ? `This session runs ${harnessName(selectedHarness)} with model ${selectedModel}.`
      : `New sessions start with ${harnessName(selectedHarness)} and model ${selectedModel}.`
    if (command.action === "model") {
      if (!command.modelId) {
        setFeedbackNotice(`${current} Pick another from the Model dropdown or send !model <model-id>.`)
        return
      }
      const modelId = resolveCommandModel(command.modelId)
      setSelectedModel(modelId)
      setFeedbackNotice(`Using ${modelId} from the next turn.`)
      return
    }
    if (!harnesses.length) throw new Error("The agent list is unavailable. Wait for it to load or reload the page.")
    const available = harnesses.map(h => h.id).join(", ")
    if (!command.harnessId) {
      setFeedbackNotice(`${current} Available agents: ${available}.`)
      return
    }
    const target = findHarness(harnesses, command.harnessId)
    if (!target) throw new Error(`Unknown agent “${command.harnessId}”. Available agents: ${available}.`)
    const modelId = command.modelId ? resolveCommandModel(command.modelId) : undefined
    if (!activeSessionId) {
      setSelectedHarness(target.id)
      if (modelId) setSelectedModel(modelId)
      setFeedbackNotice(`New sessions start with ${target.name}${modelId ? ` and model ${modelId}` : ""}.`)
      return
    }
    if (target.id === selectedHarness) {
      if (modelId) {
        setSelectedModel(modelId)
        setFeedbackNotice(`Already running ${target.name}; using ${modelId} from the next turn.`)
      } else {
        setFeedbackNotice(`${current} Pick a different agent to switch: ${available}.`)
      }
      return
    }
    const res = await api.switchHarness(activeSessionId, target.id, modelId ?? modelFor(target.id))
    await refreshSessions()
    navigateSession(res.session.id)
    setFeedbackNotice(`Switched to ${target.name} with model ${res.session.modelId} in a linked session.`)
  }

  const handleSubmitPrompt = async (prompt: string, mentions?: Mention[]) => {
    // !flag files a report about this session instead of starting a turn.
    const expectations = feedbackCommand(prompt, mentions)
    if (expectations !== undefined) {
      setFeedbackNotice("")
      if (!activeSessionId) throw new Error("Open the session that went wrong, then send !flag there.")
      if (!expectations) throw new Error("Tell us what you expected after !flag.")
      if (expectations.length > FEEDBACK_EXPECTATIONS_MAX) {
        throw new Error(`Keep feedback to ${FEEDBACK_EXPECTATIONS_MAX} characters or fewer.`)
      }
      await api.sendSessionFeedback(activeSessionId, expectations)
      setFeedbackNotice("Thanks — this session is flagged for admin review.")
      return
    }
    // !model, !agent and !help act on this session instead of starting a turn.
    const command = composerCommand(prompt, mentions, harnesses)
    if (command) {
      await runComposerCommand(command)
      return
    }
    if (!activeSessionId) {
      const options = draftSessionOptions(models, selectedModel, draft, defaults, Boolean(account), modelError)
      await openCreatedSession(() => api.createSession({
        prompt, mentions,
        ...options,
        operationKey: `op-${crypto.randomUUID()}`,
      }), () => activeSessionIdRef.current, (detail) => {
        if (detail.runs.length) setRuns(detail.runs)
        if (detail.events.length) {
          const session = { ...detail.session, status: "allocating" } satisfies Session
          newSession.current = { ...detail, session }
          setActiveSession(session)
          setTimeline(createSessionTimeline(detail.events).snapshot())
          setApprovals([])
        }
        setDraftChoice(undefined)
        setSessionChoice({ harnessId: detail.session.harnessId, modelId: detail.session.modelId })
        navigateSession(detail.session.id)
      }, creationGeneration)
      void refreshSessions().catch(() => {})
    } else {
      const sessionId = activeSessionId
      await applySubmittedRun(
        async () => (await api.sendMessage(sessionId, prompt, activeSession?.isBotChat ? undefined : selectedModel, mentions)).run,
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
    }
  }

  const listed = sessions.find(item => item.id === activeSession?.id)
  const sessionAlert = sessionAlertMessage(sessionError, recentSessionsError)

  return (
    <SlackSessions.Provider value={slackSessions}><div className="app">
      <Sidebar
        account={account}
        collapsed={activeTab === "settings" ? settingsCollapsed : activeTab === "board" ? boardCollapsed : sessionsCollapsed}
        onToggle={() => (activeTab === "settings" ? setSettingsCollapsed : activeTab === "board" ? setBoardCollapsed : setSessionsCollapsed)(value => !value)}
        mobileOpen={mobileOpen}
        onCloseMobile={closeMobileSidebar}
        activeTab={activeTab}
        onSelectTab={selectTab}
        folders={folders}
        onOrganized={() => refreshSessions().catch(() => {})}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={selectSession}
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
        boardScope={boardScope}
        onSelectBoardScope={setBoardScope}
        onMoveSessionToFolder={async (sessionId, folderId) => {
          try {
            await api.editSession(sessionId, { folderId })
            await refreshSessions()
          } catch (error) {
            setSessionError(error instanceof Error ? error.message : "Could not move this task.")
          }
        }}
        externalAction={boardAction}
        onExternalActionHandled={() => setBoardAction(undefined)}
        externalDeleting={boardDeleting}
        onExternalDeletingHandled={() => setBoardDeleting(undefined)}
        onDeleteSession={async (id) => {
          try {
            await api.deleteSession(id)
            if (activeSessionIdRef.current === id) navigateSession(null, { replace: true })
          } catch (error) {
            setSessionError(error instanceof Error ? error.message : "Could not delete this session.")
            return
          }
          await refreshSessions().catch(() => {})
        }}
      />
      <main className="main" inert={mobileOpen}>
        <div className="mobile-menu">
          <SidebarToggle collapsed={!mobileOpen} onToggle={() => setMobileOpen(open => !open)} />
          <MoyaiBrand onClick={() => { selectTab("sessions"); selectSession(null) }} />
        </div>
        {(modelError || sessionAlert || feedbackNotice || (activeTab === "sessions" && threadFailed)) && (
          <div className="app-alerts">
            {modelError && <div className="action-toast" role="alert">{modelError}<button onClick={() => location.reload()}>Retry</button></div>}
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
          <SessionView
            key={activeSessionId}
            session={activeSession && listed?.titleEdited ? { ...activeSession, title: listed.title, titleEdited: true } : activeSession}
            sessions={sessions}
            timeline={timeline}
            approvals={approvals}
            harnesses={harnesses}
            models={models}
            modelsLoading={modelsLoading}
            selectedHarness={selectedHarness}
            selectedModel={selectedModel}
            queued={runs.some(r => r.sessionId === activeSessionId && (r.status === "queued" || r.status === "running") && !r.finishedAt)}
            activeRunId={activeOrQueuedRunId(runs, activeSessionId)}
            queuesFollowUps={queuesFollowUps}
            followUpRuns={activeSessionId ? computeFollowUpRuns(runs, activeSessionId, timeline.runQueueStates) : undefined}
            runningRunId={interruptibleRunId(runs, activeSessionId)}
            compactionStartedAt={activeSessionId ? selectCompactionStartedAt(timeline, activeSessionId) : undefined}
            streamState={streamState}
            onReconnectStream={() => { transcriptRef.current?.reconnect(); retryThread() }}
            onSelectSession={(id) => { navigateSession(id); void refreshSessions().catch(() => {}) }}
            onViewBots={() => setActiveTab("bots")}
            pendingSkill={pendingSkill}
            onSkillInserted={() => setChatState(current => current.pendingSkill ? { id: current.id } : current)}
            mentionsEnabled={Boolean(account?.skillsEnabled && (!activeSession?.botId || activeSession.botPersonalTools))}
            onOpenSlackSettings={openSlackSettings}
            allowToolChoice={account?.gatewaySignIn}
            onManageRepositories={openGitHubSettings}
            onChangeHarness={setSelectedHarness}
            onChangeModel={setSelectedModel}
            onSubmitPrompt={handleSubmitPrompt}
            onInterrupt={async () => {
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
            }}
            onCheckpoint={async () => {
              if (!activeSessionId) return
              try {
                await api.checkpointSession(activeSessionId)
              } catch {
                setSessionError("Could not pause this session. Stop any active work and close Computer in other tabs.")
                return
              }
              const fresh = await api.getSession(activeSessionId, true)
              setActiveSession(current => current?.id === fresh.session.id ? fresh.session : current)
              await refreshSessions()
            }}
            onSwitchHarness={async (harnessId) => {
              if (!activeSessionId) return
              const res = await api.switchHarness(activeSessionId, harnessId, modelFor(harnessId))
              await refreshSessions()
              navigateSession(res.session.id)
            }}
            onDecideApproval={async (approvalId, approved) => {
              await api.decideApproval(approvalId, approved)
              dismissApproval(approvalId)
            }}
            onSendNow={queuesFollowUps ? async (activeRunId, queuedRunId) => {
              if (!activeSessionId) return
              try {
                await api.sendNow(activeSessionId, activeRunId, queuedRunId)
              } catch {
                if (activeSessionIdRef.current === activeSessionId) setSessionError("Couldn’t send the queued message now.")
              }
            } : undefined}
          />
        </React.Activity>}
        {activeTab === "board" && (
          <KanbanBoard
            sessions={sessions}
            folders={folders}
            harnesses={harnesses}
            models={models}
            defaults={defaults}
            modelsLoading={modelsLoading}
            modelError={modelError}
            signedIn={Boolean(account)}
            scope={boardScope}
            sidebarCollapsed={boardCollapsed}
            onSelectScope={setBoardScope}
            onOpenSession={(id) => {
              setActiveTab("sessions")
              navigateSession(id)
              void refreshSessions().catch(() => {})
            }}
            onOrganized={() => refreshSessions().catch(() => {})}
            onAction={setBoardAction}
            onDeleteSession={setBoardDeleting}
          />
        )}
        {activeTab === "skills" && account?.skillsEnabled && <SkillsPanel onUse={addSkill} hubUrl={account.skillsHubUrl} />}
        {activeTab === "bots" && (
          <BotsPanel
            accountId={accountId}
            onOpenSession={(id) => {
              setSessionsCollapsed(false)
              setActiveTab("sessions")
              navigateSession(id)
              void refreshSessions().catch(() => {})
            }}
          />
        )}
        {activeTab === "automations" && (
          <AutomationsPanel
            initialTrigger={automationTrigger}
            onInitialTriggerConsumed={() => setAutomationTrigger(undefined)}
            onNavigateIntegrations={() => setActiveTab("integrations")}
            onOpenSession={(id) => {
              setActiveTab("sessions")
              navigateSession(id)
              void refreshSessions().catch(() => {})
            }}
          />
        )}
        {activeTab === "integrations" && (
          <IntegrationsPanel
            onOpenSlackSettings={openSlackSettings}
            onOpenGitHubSettings={openGitHubSettings}
            gatewaySignIn={Boolean(account?.gatewaySignIn)}
            onCreateAutomation={(provider) => { setAutomationTrigger(provider); setActiveTab("automations") }}
          />
        )}
        {activeTab === "settings" && account && (
          <React.Suspense fallback={<p role="status">Loading settings…</p>}>
            <Settings account={account} onAccountChange={onAccountChange} section={settingsSection} onSelectSection={setSettingsSection}
              harnesses={harnesses} models={models} modelsError={modelError}
              onCatalogChange={refreshHarnessCatalog}
              onOpenSession={(id) => {
                setActiveTab("sessions")
                navigateSession(id)
                void refreshSessions().catch(() => {})
              }}
              onGatewayChange={settings => {
                setGatewayRevision(settings.updatedAt)
                onAccountChange({
                  gatewaySignIn: Boolean(account?.subject && settings.method === "token-exchange"),
                  skillsEnabled: settings.supportsPasswordSkills || account?.signIn === "sso",
                  skillsHubUrl: settings.url + "/ui/skills",
                })
              }}
              githubReturn={githubReturn} onGitHubReturnHandled={() => setGitHubReturn(current => current.error ? { ...current, error: null } : current)}
              collapsed={settingsCollapsed} onCollapse={() => setSettingsCollapsed(true)} />
          </React.Suspense>
        )}
      </main>
    </div></SlackSessions.Provider>
  )
}

function Root({ initialSlack }: { initialSlack: ReturnType<typeof readSlackReturn> }) {
  React.useLayoutEffect(initializeAppearance, [])
  const [slack, setSlack] = React.useState(initialSlack)
  return <GatewaySignIn>{(account, update) => {
    if (!slack) return <App account={account} onAccountChange={update} />
    const props = { token: slack.token, account: account?.email || account?.name, onDone: () => setSlack(null) }
    return slack.signIn ? <SlackSignIn {...props} /> : <SlackProfileLink {...props} allowToolChoice={account?.gatewaySignIn} />
  }}</GatewaySignIn>
}

const chunkReloadDeps: ChunkReloadDeps = {
  storage: {
    getItem: key => window.sessionStorage.getItem(key),
    setItem: (key, value) => window.sessionStorage.setItem(key, value),
  },
  reload: () => window.location.reload(),
  now: Date.now,
  href: () => window.location.href,
}
installChunkReloadHandlers(window, chunkReloadDeps)

// Opening a Slack link over an existing home tab changes only the fragment.
// Run the same session check as a new tab, including SSO for expired grants.
window.addEventListener("hashchange", () => {
  if (parseSlackReturn(location.hash.slice(1))) location.reload()
})

const slackFragment = location.hash.slice(1)
const slackReturn = readSlackReturn(slackFragment)
// The private token must not stay in the address bar.
if (parseSlackReturn(slackFragment)) history.replaceState(history.state, "", location.pathname + location.search)

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary onError={(error) => { if (isChunkLoadError(error)) reloadOnceOnChunkError(chunkReloadDeps) }}>
    <Root initialSlack={slackReturn} />
  </ErrorBoundary>,
)
