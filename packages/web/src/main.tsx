import React from "react"
import { createRoot } from "react-dom/client"
import { preferredHarness, type Approval, type HarnessEntry, type Session, type SessionEvent, type Mention, type SkillRef } from "@moyai/shared"
import "@/theme.css"
import "./style.css"
import "./product-shell.css"
import { initializeAppearance } from "./appearance"
import { GatewaySignIn, type AccountUpdate, type GatewayAccount } from "./components/GatewaySignIn"
import { readSlackProfileLink, SlackProfileLink } from "./components/SlackProfileLink"
import { Sidebar, type NavTab } from "./components/Sidebar"
import type { SettingsSection } from "./components/Settings"
import { SidebarToggle } from "./brand"
import { SkillsPanel } from "./components/Skills"
import { SessionView } from "./components/SessionView"
import {
  AutomationsPanel,
  BotsPanel,
  IntegrationsPanel,
} from "./components/Panels"
import { api, subscribeSessionEvents, type ModelItem } from "./v2-api"

const Settings = React.lazy(() => import("./components/Settings"))

initializeAppearance()

function App({ account, onAccountChange }: { account?: GatewayAccount; onAccountChange: AccountUpdate }) {
  const [githubReturn, setGitHubReturn] = React.useState(() => {
    const params = new URLSearchParams(window.location.search)
    return { result: params.get("github"), error: params.get("github_error") }
  })
  const [automationTrigger, setAutomationTrigger] = React.useState<"slack" | "webhook" | undefined>()
  const [collapsed, setCollapsed] = React.useState(false)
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
  const [sessions, setSessions] = React.useState<Session[]>([])
  // Navigating away also discards any skill waiting for this chat's editor.
  const [{ id: activeSessionId, pendingSkill }, setChat] = React.useState<{
    id: string | null
    pendingSkill?: SkillRef
  }>({ id: null })
  const [activeSession, setActiveSession] = React.useState<Session | null>(null)
  const addSkill = (skill: SkillRef) => {
    const selected = activeSession?.id === activeSessionId ? activeSession : sessions.find(s => s.id === activeSessionId)
    setChat({ id: selected && !selected.botId ? selected.id : null, pendingSkill: skill })
    setActiveTab("sessions")
  }
  const [events, setEvents] = React.useState<SessionEvent[]>([])
  const [approvals, setApprovals] = React.useState<Approval[]>([])
  const [harnesses, setHarnesses] = React.useState<HarnessEntry[]>([])
  const [models, setModels] = React.useState<ModelItem[]>([])

  const [selectedHarness, setSelectedHarnessState] = React.useState("claude-code")
  const [selectedModel, setSelectedModel] = React.useState(account ? "" : "claude-opus-4-6")
  const accountId = account?.id
  const [sessionError, setSessionError] = React.useState("")
  const [modelError, setModelError] = React.useState("")
  const modelFor = (harness: string) => {
    if (harness === "claude-code") return models.find(m => /claude|fable|opus|sonnet/i.test(m.id))?.id
    if (harness === "codex") return models.find(m => /sol|astra|gpt-|codex/i.test(m.id))?.id
  }
  const setSelectedHarness = (harness: string) => {
    setSelectedHarnessState(harness)
    const model = modelFor(harness)
    if (model) setSelectedModel(model)
  }
  const closeMobileSidebar = React.useCallback(() => setMobileOpen(false), [])

  React.useEffect(() => {
    const desktop = window.matchMedia("(min-width: 601px)")
    const handleResize = () => { if (desktop.matches) setMobileOpen(false) }
    desktop.addEventListener("change", handleResize)
    return () => desktop.removeEventListener("change", handleResize)
  }, [])

  React.useEffect(() => {
    if (activeTab !== "sessions") document.title = `${activeTab[0].toUpperCase()}${activeTab.slice(1)} · Moyai`
  }, [activeTab])

  const selectTab = (tab: NavTab) => {
    setMobileOpen(false)
    setActiveTab(tab)
  }

  const selectSession = (id: string | null) => {
    setChat({ id })
    setMobileOpen(false)
  }

  const refreshSessions = React.useCallback(async () => {
    const res = await api.listSessions()
    setSessions(res.sessions)
  }, [])

  React.useEffect(() => {
    void Promise.all([
      api.harnesses().then((r) => setHarnesses(r.harnesses)),
      api.models().then((r) => {
        const rankModel = (id: string): number => {
          const lower = id.toLowerCase()
          if (lower.includes("healthcare")) return 50
          if (/fable/.test(lower)) return 0
          if (/opus/.test(lower)) return 1
          if (/^gpt-6\.2-sol$/.test(lower)) return 2
          if (/sol/.test(lower)) return 3
          if (/^gpt-6\.3-astra$/.test(lower)) return 4
          if (/astra/.test(lower)) return 5
          if (/sonnet/.test(lower)) return 6
          if (/^(tts-|whisper|text-embedding|dall-e|gpt-image|gpt-audio|gpt-realtime|gpt-live|gpt-transcribe|omni-moderation|ft:)/.test(lower)) return 99
          return 20
        }
        const sorted = [...r.models].sort((a, b) => {
          const diff = rankModel(a.id) - rankModel(b.id)
          if (diff !== 0) return diff
          return b.id.localeCompare(a.id)
        })
        setModels(sorted)
        if (accountId && !sorted.length) setModelError("Your team has no available models in LiteLLM Gateway.")
        const preferred = sorted[0]
        if (preferred) {
          setSelectedModel(preferred.id)
          setSelectedHarnessState(preferredHarness(preferred.id))
        }
      }),
      refreshSessions(),
    ]).catch((error) => setModelError(error.message))
  }, [refreshSessions, accountId])

  React.useEffect(() => {
    if (!activeSessionId) {
      setActiveSession(null)
      setEvents([])
      setApprovals([])
      return
    }
    setSessionError("")
    let unsub: (() => void) | null = null
    let cancelled = false

    void api.getSession(activeSessionId).then((detail) => {
      if (cancelled) return
      setActiveSession(detail.session)
      if (!detail.session.isBotChat) {
        setSelectedHarnessState(detail.session.harnessId)
        setSelectedModel(detail.session.modelId)
      }
      setEvents(detail.events)
      setApprovals(detail.approvals)
      let lastToolRun: string | null = null
      let refresh = 0
      const cursor = detail.events.at(-1)?.seq ?? 0
      unsub = subscribeSessionEvents(activeSessionId, cursor, (evt) => {
        setEvents((prev) => (prev.some((p) => p.seq === evt.seq) ? prev : [...prev, evt]))
        // A queued turn can still look idle when the user message arrives.
        // Refresh once the worker actually starts using tools.
        const firstTool = evt.kind === "tool_call" && evt.runId !== lastToolRun
        if (firstTool) lastToolRun = evt.runId
        if (
          firstTool ||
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
          evt.kind === "error"
        ) {
          const revision = ++refresh
          void api.getSession(activeSessionId).then((fresh) => {
            if (cancelled || revision !== refresh) return
            setActiveSession(fresh.session)
            setApprovals(fresh.approvals)
          })
          void refreshSessions()
        }
      })
    }).catch(error => {
      if (cancelled) return
      setSessionError(error.message)
      setChat({ id: null })
      void refreshSessions()
    })

    return () => {
      cancelled = true
      unsub?.()
    }
  }, [activeSessionId, refreshSessions])

  const handleSubmitPrompt = async (prompt: string, mentions?: Mention[]) => {
    if (account && !selectedModel) throw new Error(modelError || "Waiting for your LiteLLM models.")
    if (!activeSessionId) {
      const res = await api.createSession({
        prompt, mentions,
        harnessId: selectedHarness,
        modelId: selectedModel,
        operationKey: `op-${crypto.randomUUID()}`,
      })
      await refreshSessions()
      setChat({ id: res.session.id })
    } else {
      await api.sendMessage(activeSessionId, prompt, activeSession?.isBotChat ? undefined : selectedModel, mentions)
    }
  }

  return (
    <div className={`app ${collapsed || activeTab !== "sessions" ? "sidebar-collapsed" : ""}`}>
      <Sidebar
        account={account}
        collapsed={collapsed}
        onToggle={() => setCollapsed((c) => !c)}
        mobileOpen={mobileOpen}
        onCloseMobile={closeMobileSidebar}
        activeTab={activeTab}
        onSelectTab={selectTab}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={selectSession}
        onDeleteSession={async (id) => {
          try {
            await api.deleteSession(id)
            if (activeSessionId === id) setChat({ id: null })
            await refreshSessions()
          } catch (error) {
            setSessionError(error instanceof Error ? error.message : "Could not delete this session.")
          }
        }}
      />
      <main className="main" inert={mobileOpen}>
        <div className="mobile-menu">
          <SidebarToggle collapsed={!mobileOpen} onToggle={() => setMobileOpen((open) => !open)} />
        </div>
        {modelError && <div className="action-toast" role="alert">{modelError}<button onClick={() => location.reload()}>Retry</button></div>}
        {sessionError && <div className="action-toast" role="alert">{sessionError}<button onClick={() => setSessionError("")}>Dismiss</button></div>}
        {/* Keep the draft and undo history when browsing the skill library. */}
        {(activeTab === "sessions" || activeTab === "skills") && (activeSession?.id ?? null) === activeSessionId &&
        <React.Activity mode={activeTab === "sessions" ? "visible" : "hidden"}>
          <SessionView
            key={activeSessionId}
            session={activeSession}
            sessions={sessions}
            events={events}
            approvals={approvals}
            harnesses={harnesses}
            models={models}
            selectedHarness={selectedHarness}
            selectedModel={selectedModel}
            onSelectSession={(id) => { setChat({ id }); void refreshSessions() }}
            onViewBots={() => setActiveTab("bots")}
            pendingSkill={pendingSkill}
            onSkillInserted={() => setChat({ id: activeSessionId })}
            onViewSkills={account?.skillsEnabled && !activeSession?.botId ? () => selectTab("skills") : undefined}
            onManageRepositories={() => { setSettingsSection("github"); setActiveTab("settings") }}
            onChangeHarness={setSelectedHarness}
            onChangeModel={setSelectedModel}
            onSubmitPrompt={handleSubmitPrompt}
            onInterrupt={async () => {
              if (activeSessionId) await api.interruptSession(activeSessionId)
            }}
            onCheckpoint={async () => {
              if (!activeSessionId) return
              try {
                await api.checkpointSession(activeSessionId)
              } catch {
                setSessionError("Could not pause this session. Stop any active work and close Computer in other tabs.")
                return
              }
              const fresh = await api.getSession(activeSessionId)
              setActiveSession(fresh.session)
              await refreshSessions()
            }}
            onSwitchHarness={async (harnessId) => {
              if (!activeSessionId) return
              const res = await api.switchHarness(activeSessionId, harnessId, modelFor(harnessId))
              await refreshSessions()
              setChat({ id: res.session.id })
            }}
            onDecideApproval={async (approvalId, approved) => {
              await api.decideApproval(approvalId, approved)
              if (activeSessionId) {
                const fresh = await api.getSession(activeSessionId)
                setApprovals(fresh.approvals)
              }
            }}
          />
        </React.Activity>}
        {activeTab === "skills" && account?.skillsEnabled && <SkillsPanel onUse={addSkill} hubUrl={account.skillsHubUrl} />}
        {activeTab === "bots" && (
          <BotsPanel
            onOpenSession={(id) => {
              setActiveTab("sessions")
              setChat({ id })
              void refreshSessions()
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
              setChat({ id })
              void refreshSessions()
            }}
          />
        )}
        {activeTab === "integrations" && <IntegrationsPanel gatewaySignIn={Boolean(account?.gatewaySignIn)} onCreateAutomation={(provider) => { setAutomationTrigger(provider); setActiveTab("automations") }} onOpenSlackSettings={account?.role === "admin" ? () => { setSettingsSection("slack"); selectTab("settings") } : undefined} />}
        {activeTab === "settings" && account && (
          <React.Suspense fallback={<p role="status">Loading settings…</p>}>
            <Settings account={account} onAccountChange={onAccountChange} section={settingsSection} onSelectSection={setSettingsSection}
              githubReturn={githubReturn} onGitHubReturnHandled={() => setGitHubReturn(current => current.error ? { ...current, error: null } : current)} />
          </React.Suspense>
        )}
      </main>
    </div>
  )
}

function Root({ initialSlackToken }: { initialSlackToken: string | null }) {
  const [slackToken, setSlackToken] = React.useState(initialSlackToken)
  return <GatewaySignIn>{(account, update) => slackToken
    ? <SlackProfileLink token={slackToken} onDone={() => setSlackToken(null)} />
    : <App account={account} onAccountChange={update} />}</GatewaySignIn>
}

createRoot(document.getElementById("root")!).render(<Root initialSlackToken={readSlackProfileLink()} />)
