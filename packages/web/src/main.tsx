import React from "react"
import { createRoot } from "react-dom/client"
import type { Approval, HarnessEntry, Session, SessionEvent } from "@moyai/shared"
import "@/theme.css"
import "./style.css"
import "./product-shell.css"
import { initializeAppearance } from "./appearance"
import { GatewaySignIn, type GatewayAccount } from "./components/GatewaySignIn"
import { Sidebar, type NavTab } from "./components/Sidebar"
import { SidebarToggle } from "./brand"
import { SessionView } from "./components/SessionView"
import { AdminIntegrations } from "./components/AdminIntegrations"
import {
  AutomationsPanel,
  BotsPanel,
  IntegrationsPanel,
} from "./components/Panels"
import { api, subscribeSessionEvents, type ModelItem } from "./v2-api"

initializeAppearance()

const adminPath = "/admin/integrations"

function App({ account, canManageIntegrations }: { account?: GatewayAccount; canManageIntegrations: boolean }) {
  const [automationTrigger, setAutomationTrigger] = React.useState<"slack" | "webhook" | undefined>()
  const [collapsed, setCollapsed] = React.useState(false)
  const [mobileOpen, setMobileOpen] = React.useState(false)
  const [activeTab, setActiveTab] = React.useState<NavTab>(() => {
    if (location.pathname === adminPath) return canManageIntegrations ? "admin" : "integrations"
    return new URLSearchParams(location.search).has("github") ? "integrations" : "sessions"
  })
  const [sessions, setSessions] = React.useState<Session[]>([])
  const [activeSessionId, setActiveSessionId] = React.useState<string | null>(null)
  const [activeSession, setActiveSession] = React.useState<Session | null>(null)
  const [events, setEvents] = React.useState<SessionEvent[]>([])
  const [approvals, setApprovals] = React.useState<Approval[]>([])
  const [harnesses, setHarnesses] = React.useState<HarnessEntry[]>([])
  const [models, setModels] = React.useState<ModelItem[]>([])

  const [selectedHarness, setSelectedHarnessState] = React.useState("claude-code")
  const [selectedModel, setSelectedModel] = React.useState(account ? "" : "claude-opus-4-6")
  const [modelError, setModelError] = React.useState("")
  const setSelectedHarness = React.useCallback(
    (harnessId: string) => {
      setSelectedHarnessState(harnessId)
      if (models.length === 0) return
      if (harnessId === "claude-code") {
        const anthropic = models.find((m) => /claude|fable|opus|sonnet/i.test(m.id))
        if (anthropic) setSelectedModel(anthropic.id)
      } else if (harnessId === "codex") {
        const openai = models.find((m) => /sol|astra|gpt-|codex/i.test(m.id))
        if (openai) setSelectedModel(openai.id)
      }
    },
    [models],
  )
  const closeMobileSidebar = React.useCallback(() => setMobileOpen(false), [])

  React.useEffect(() => {
    const desktop = window.matchMedia("(min-width: 601px)")
    const handleResize = () => { if (desktop.matches) setMobileOpen(false) }
    desktop.addEventListener("change", handleResize)
    return () => desktop.removeEventListener("change", handleResize)
  }, [])

  React.useEffect(() => {
    if (activeTab === "admin") {
      document.title = "Admin · Integrations · Moyai"
      history.replaceState(null, "", adminPath)
    } else {
      if (location.pathname === adminPath) history.replaceState(null, "", "/")
      if (activeTab !== "sessions") document.title = `${activeTab[0].toUpperCase()}${activeTab.slice(1)} · Moyai`
    }
  }, [activeTab])

  const selectTab = (tab: NavTab) => {
    setActiveTab(tab)
    setMobileOpen(false)
  }

  const selectSession = (id: string | null) => {
    setActiveSessionId(id)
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
        if (account && !sorted.length) setModelError("Your team has no available models in LiteLLM Gateway.")
        const preferred = sorted[0]
        if (preferred) {
          setSelectedModel(preferred.id)
          if (!/claude|fable|opus|sonnet/i.test(preferred.id)) {
            setSelectedHarnessState("codex")
          }
        }
      }),
      refreshSessions(),
    ]).catch((error) => setModelError(error.message))
  }, [refreshSessions, account])

  React.useEffect(() => {
    if (!activeSessionId) {
      setActiveSession(null)
      setEvents([])
      setApprovals([])
      return
    }
    let unsub: (() => void) | null = null
    let cancelled = false

    void api.getSession(activeSessionId).then((detail) => {
      if (cancelled) return
      setActiveSession(detail.session)
      setEvents(detail.events)
      setApprovals(detail.approvals)
      const cursor = detail.events.at(-1)?.seq ?? 0
      unsub = subscribeSessionEvents(activeSessionId, cursor, (evt) => {
        setEvents((prev) => (prev.some((p) => p.seq === evt.seq) ? prev : [...prev, evt]))
        if (
          evt.kind === "assistant_message" ||
          evt.kind === "sandbox_allocated" ||
          evt.kind === "sandbox_checkpointed" ||
          evt.kind === "sandbox_released" ||
          evt.kind === "approval_request" ||
          evt.kind === "error"
        ) {
          void api.getSession(activeSessionId).then((fresh) => {
            setActiveSession(fresh.session)
            setApprovals(fresh.approvals)
          })
          void refreshSessions()
        }
      })
    })

    return () => {
      cancelled = true
      unsub?.()
    }
  }, [activeSessionId, refreshSessions])

  const handleSubmitPrompt = async (prompt: string) => {
    if (account && !selectedModel) throw new Error(modelError || "Waiting for your LiteLLM models.")
    if (!activeSessionId) {
      const res = await api.createSession({
        prompt,
        harnessId: selectedHarness,
        modelId: selectedModel,
        operationKey: `op-${crypto.randomUUID()}`,
      })
      await refreshSessions()
      setActiveSessionId(res.session.id)
      return
    }
    await api.sendMessage(activeSessionId, prompt, selectedModel)
  }

  return (
    <div className={`app ${collapsed || activeTab !== "sessions" ? "sidebar-collapsed" : ""}`}>
      <Sidebar
        account={account}
        canManageIntegrations={canManageIntegrations}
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
          await api.deleteSession(id)
          if (activeSessionId === id) setActiveSessionId(null)
          await refreshSessions()
        }}
      />
      <main className="main" inert={mobileOpen}>
        <div className="mobile-menu">
          <SidebarToggle collapsed={!mobileOpen} onToggle={() => setMobileOpen((open) => !open)} />
        </div>
        {modelError && <div className="action-toast" role="alert">{modelError}<button onClick={() => location.reload()}>Retry</button></div>}
        {activeTab === "sessions" && (
          <SessionView
            session={activeSession}
            sessions={sessions}
            events={events}
            approvals={approvals}
            harnesses={harnesses}
            models={models}
            selectedHarness={selectedHarness}
            selectedModel={selectedModel}
            onSelectSession={setActiveSessionId}
            onViewBots={() => setActiveTab("bots")}
            onManageRepositories={() => setActiveTab("integrations")}
            onChangeHarness={setSelectedHarness}
            onChangeModel={setSelectedModel}
            onSubmitPrompt={handleSubmitPrompt}
            onInterrupt={async () => {
              if (activeSessionId) await api.interruptSession(activeSessionId)
            }}
            onCheckpoint={async () => {
              if (!activeSessionId) return
              await api.checkpointSession(activeSessionId)
              const fresh = await api.getSession(activeSessionId)
              setActiveSession(fresh.session)
              await refreshSessions()
            }}
            onSwitchHarness={async (harnessId) => {
              if (!activeSessionId) return
              setSelectedHarness(harnessId)
              const res = await api.switchHarness(activeSessionId, harnessId)
              await refreshSessions()
              setActiveSessionId(res.session.id)
            }}
            onDecideApproval={async (approvalId, approved) => {
              await api.decideApproval(approvalId, approved)
              if (activeSessionId) {
                const fresh = await api.getSession(activeSessionId)
                setApprovals(fresh.approvals)
              }
            }}
          />
        )}
        {activeTab === "bots" && (
          <BotsPanel
            onOpenSession={(id) => {
              setActiveTab("sessions")
              setActiveSessionId(id)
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
              setActiveSessionId(id)
              void refreshSessions()
            }}
          />
        )}
        {activeTab === "integrations" && <IntegrationsPanel
          onManage={canManageIntegrations ? () => selectTab("admin") : undefined}
          onCreateAutomation={(provider) => { setAutomationTrigger(provider); setActiveTab("automations") }}
        />}
        {activeTab === "admin" && canManageIntegrations && <AdminIntegrations onWorkspace={() => selectTab("integrations")} />}
      </main>
    </div>
  )
}

createRoot(document.getElementById("root")!).render(
  <GatewaySignIn>{(account, canManageIntegrations) => <App account={account} canManageIntegrations={canManageIntegrations} />}</GatewaySignIn>,
)
