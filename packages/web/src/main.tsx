import React from "react"
import { createRoot } from "react-dom/client"
import type { Approval, Blueprint, HarnessEntry, Session, SessionEvent } from "@moyai/shared"
import "@/theme.css"
import "./style.css"
import "./product-shell.css"
import { initializeAppearance } from "./appearance"
import { SpaceBackdrop } from "./space-backdrop"
import { Sidebar, type NavTab } from "./components/Sidebar"
import { SessionView } from "./components/SessionView"
import {
  AutomationsPanel,
  BotsPanel,
  IntegrationsPanel,
  RuntimePanel,
} from "./components/Panels"
import { api, subscribeSessionEvents, type ModelItem, type PoolStatus } from "./v2-api"

initializeAppearance()

function App() {
  const [collapsed, setCollapsed] = React.useState(false)
  const [activeTab, setActiveTab] = React.useState<NavTab>("sessions")
  const [sessions, setSessions] = React.useState<Session[]>([])
  const [activeSessionId, setActiveSessionId] = React.useState<string | null>(null)
  const [activeSession, setActiveSession] = React.useState<Session | null>(null)
  const [events, setEvents] = React.useState<SessionEvent[]>([])
  const [approvals, setApprovals] = React.useState<Approval[]>([])
  const [harnesses, setHarnesses] = React.useState<HarnessEntry[]>([])
  const [blueprints, setBlueprints] = React.useState<Blueprint[]>([])
  const [models, setModels] = React.useState<ModelItem[]>([])
  const [pool, setPool] = React.useState<PoolStatus | null>(null)

  const [selectedHarness, setSelectedHarness] = React.useState("claude-code")
  const [selectedBlueprint, setSelectedBlueprint] = React.useState("portable-default")
  const [selectedModel, setSelectedModel] = React.useState("gpt-4o-mini")

  const refreshPool = React.useCallback(async () => {
    const res = await api.runtimeStatus()
    setPool(res.pool)
  }, [])

  const refreshSessions = React.useCallback(async () => {
    const [res] = await Promise.all([api.listSessions(), refreshPool()])
    setSessions(res.sessions)
  }, [refreshPool])

  React.useEffect(() => {
    if (activeTab === "runtime") {
      void refreshPool()
    }
  }, [activeTab, refreshPool])

  React.useEffect(() => {
    void Promise.all([
      api.harnesses().then((r) => setHarnesses(r.harnesses)),
      api.blueprints().then((r) => setBlueprints(r.blueprints)),
      api.models().then((r) => {
        setModels(r.models)
        const preferred =
          r.models.find((m) => /^(claude-sonnet|gpt-5-mini|gpt-4o-mini|gpt-4o)/i.test(m.id)) ??
          r.models.find((m) => !/^(tts-|whisper|text-embedding|dall-e)/i.test(m.id)) ??
          r.models[0]
        if (preferred) setSelectedModel(preferred.id)
      }),
      refreshSessions(),
    ])
  }, [refreshSessions])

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
    if (!activeSessionId) {
      const res = await api.createSession({
        prompt,
        harnessId: selectedHarness,
        blueprintId: selectedBlueprint,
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
    <div className="relative flex h-screen w-screen overflow-hidden bg-background text-foreground">
      <SpaceBackdrop />
      <div className="relative z-10 flex h-full w-full">
        <Sidebar
          collapsed={collapsed}
          onToggle={() => setCollapsed((c) => !c)}
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSelectSession={setActiveSessionId}
          onDeleteSession={async (id) => {
            await api.deleteSession(id)
            if (activeSessionId === id) setActiveSessionId(null)
            await refreshSessions()
          }}
        />
        {activeTab === "sessions" && (
          <SessionView
            session={activeSession}
            events={events}
            approvals={approvals}
            harnesses={harnesses}
            blueprints={blueprints}
            models={models}
            selectedHarness={selectedHarness}
            selectedBlueprint={selectedBlueprint}
            selectedModel={selectedModel}
            onChangeHarness={setSelectedHarness}
            onChangeBlueprint={setSelectedBlueprint}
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
            onOpenSession={(id) => {
              setActiveTab("sessions")
              setActiveSessionId(id)
              void refreshSessions()
            }}
          />
        )}
        {activeTab === "integrations" && <IntegrationsPanel />}
        {activeTab === "runtime" && (
          <RuntimePanel harnesses={harnesses} blueprints={blueprints} pool={pool} />
        )}
      </div>
    </div>
  )
}

createRoot(document.getElementById("root")!).render(<App />)
