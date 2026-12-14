import React from "react"
import type { Automation, Bot, Connection } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api } from "../v2-api"

export function BotsPanel({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const [bots, setBots] = React.useState<Bot[]>([])
  const [name, setName] = React.useState("")
  const [prompt, setPrompt] = React.useState("")

  const load = () => void api.listBots().then((r) => setBots(r.bots))
  React.useEffect(load, [])

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl space-y-4">
        <h2 className="text-lg font-semibold">Reusable Bots</h2>
        <Card className="flex gap-2 p-4">
          <Input placeholder="Bot name" value={name} onChange={(e) => setName(e.target.value)} />
          <Input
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
        <div className="grid gap-3">
          {bots.map((b) => (
            <Card key={b.id} className="flex items-center justify-between p-4">
              <div>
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
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl space-y-4">
        <h2 className="text-lg font-semibold">Automations & Schedules</h2>
        <Card className="grid gap-2 p-4 md:grid-cols-4">
          <Input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <Input placeholder="Cron" value={cron} onChange={(e) => setCron(e.target.value)} />
          <Input placeholder="Prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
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
        <div className="grid gap-3">
          {items.map((a) => (
            <Card key={a.id} className="flex items-center justify-between p-4">
              <div>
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
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl space-y-4">
        <h2 className="text-lg font-semibold">Integrations</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {PROVIDERS.map((provider) => {
            const existing = conns.find((c) => c.provider === provider)
            return (
              <Card key={provider} className="flex items-center justify-between p-4">
                <div>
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
