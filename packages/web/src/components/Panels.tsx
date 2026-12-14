import React from "react"
import type { Automation, Bot, Connection } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api } from "../v2-api"
import "./panels.css"

export function BotsPanel({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const [bots, setBots] = React.useState<Bot[]>([])
  const [name, setName] = React.useState("")
  const [prompt, setPrompt] = React.useState("")

  const load = () => void api.listBots().then((r) => setBots(r.bots))
  React.useEffect(load, [])

  return (
    <div className="management-panel">
      <div className="panel-content">
        <h2 className="text-lg font-semibold">Reusable Bots</h2>
        <Card className="panel-form panel-bot-form">
          <Input aria-label="Bot name" placeholder="Bot name" value={name} onChange={(e) => setName(e.target.value)} />
          <Input
            aria-label="System instructions"
            placeholder="System instructions"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <Button
            onClick={async () => {
              if (!name.trim()) return
              await api.createBot({ name: name.trim(), systemPrompt: prompt })
              setName("")
              setPrompt("")
              load()
            }}
          >
            Create Bot
          </Button>
        </Card>
        <div className="panel-list">
          {bots.map((b) => (
            <Card key={b.id} className="panel-record">
              <div className="panel-record-copy">
                <div className="font-medium">{b.name}</div>
                <div className="text-xs text-muted-foreground">
                  {b.harnessId} · {b.modelId} · max {b.maxChildSessions} child sessions
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  const res = await api.delegateBot(b.id, "Start delegated task")
                  onOpenSession(res.session.id)
                }}
              >
                Delegate Session
              </Button>
            </Card>
          ))}
        </div>
      </div>
    </div>
  )
}

export function AutomationsPanel({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const [items, setItems] = React.useState<Automation[]>([])
  const [name, setName] = React.useState("")
  const [cron, setCron] = React.useState("0 9 * * *")
  const [prompt, setPrompt] = React.useState("")

  const load = () => void api.listAutomations().then((r) => setItems(r.automations))
  React.useEffect(load, [])

  return (
    <div className="management-panel">
      <div className="panel-content">
        <h2 className="text-lg font-semibold">Automations & Schedules</h2>
        <Card className="panel-form panel-automation-form">
          <Input aria-label="Schedule name" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <Input aria-label="Cron expression" placeholder="Cron" value={cron} onChange={(e) => setCron(e.target.value)} />
          <Input aria-label="Scheduled prompt" placeholder="Prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <Button
            onClick={async () => {
              if (!name.trim() || !prompt.trim()) return
              await api.createAutomation({
                name: name.trim(),
                triggerType: "cron",
                cronExpression: cron,
                prompt,
              })
              setName("")
              setPrompt("")
              load()
            }}
          >
            Add Schedule
          </Button>
        </Card>
        <div className="panel-list">
          {items.map((a) => (
            <Card key={a.id} className="panel-record">
              <div className="panel-record-copy">
                <div className="font-medium">{a.name}</div>
                <div className="text-xs text-muted-foreground">
                  {a.triggerType} {a.cronExpression ?? a.webhookProvider ?? ""} · {a.harnessId}
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  const res = await api.runAutomation(a.id)
                  if (res.sessionId) onOpenSession(res.sessionId)
                }}
              >
                Run Now
              </Button>
            </Card>
          ))}
        </div>
      </div>
    </div>
  )
}

const PROVIDERS: Connection["provider"][] = [
  "slack",
  "github",
  "linear",
  "notion",
  "google",
  "pylon",
  "granola",
]

export function IntegrationsPanel() {
  const [conns, setConns] = React.useState<Connection[]>([])
  const load = () => void api.listConnections().then((r) => setConns(r.connections))
  React.useEffect(load, [])

  return (
    <div className="management-panel">
      <div className="panel-content">
        <h2 className="text-lg font-semibold">Integrations</h2>
        <div className="panel-list panel-integrations">
          {PROVIDERS.map((provider) => {
            const existing = conns.find((c) => c.provider === provider)
            return (
              <Card key={provider} className="panel-record">
                <div className="panel-record-copy">
                  <div className="font-medium capitalize">{provider}</div>
                  <div className="text-xs text-muted-foreground">
                    {existing ? `Connected (${existing.scope})` : "Not connected"}
                  </div>
                </div>
                {existing ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      await api.deleteConnection(existing.id)
                      load()
                    }}
                  >
                    Disconnect
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    onClick={async () => {
                      await api.createConnection({ provider, displayName: provider })
                      load()
                    }}
                  >
                    Connect
                  </Button>
                )}
              </Card>
            )
          })}
        </div>
      </div>
    </div>
  )
}
