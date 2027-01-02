import React from "react"
import { Bot, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, ManagementDialog, PanelHeader, SearchField, useLoad } from "./ManagementUI"
import "./integrations.css"

export function AgentsPanel({ query, onQueryChange }: { query: string; onQueryChange: (value: string) => void }) {
  const { data, error, refresh } = useLoad(api.listGatewayAgents)
  const [selectedId, select] = React.useState<string | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const agents = error ? [] : data?.agents ?? []
  const filter = query.trim().toLowerCase()
  const visible = agents.filter(agent => [agent.name, agent.description, ...agent.skills]
    .some(value => value.toLowerCase().includes(filter)))
  const selected = agents.find(agent => agent.id === selectedId)
  return <div className="management-panel"><div className="panel-content">
    <PanelHeader title="Agents" description="Agents you can access through the AI Gateway.">
      <Button variant="ghost" size="icon" aria-label="Refresh agents" title="Refresh" disabled={refreshing || (!data && !error)}
        onClick={() => { setRefreshing(true); void refresh().finally(() => setRefreshing(false)) }}>
        <RefreshCw className={refreshing ? "spinning" : undefined} />
      </Button>
    </PanelHeader>
    <div className="management-toolbar">
      <SearchField value={query} onChange={onQueryChange} placeholder="Search agents" />
    </div>
    {error ? <ErrorNotice>{error}</ErrorNotice>
      : !data ? <p role="status">Loading agents…</p>
      : !agents.length ? <EmptyState icon={Bot} title="No agents available" description="Agents appear here when your gateway account has access to them." />
      : <section className="integration-grid" aria-label="Gateway agents">
        {visible.map(agent => <div key={agent.id} className="integration-card">
          <button type="button" className="integration-card-main" onClick={() => select(agent.id)}>
            <Bot aria-hidden /><strong>{agent.name}</strong>
            {agent.description && <small>{agent.description}</small>}
          </button>
        </div>)}
        {!visible.length && <p className="management-muted" role="status">No agents match your search.</p>}
      </section>}
    {selected && <ManagementDialog open onOpenChange={open => { if (!open) select(null) }} title={selected.name}
      icon={<Bot />} description={selected.description}>
      <div className="integration-details">
        {selected.skills.length > 0 && <div><strong>Skills</strong><p>{selected.skills.join(", ")}</p></div>}
        <CopyValue label="Gateway agent ID" value={selected.id} />
        <CopyValue label="Chat prompt" value={`Ask ${selected.name} (${selected.botId ?? `gateway:${selected.id}`}) to `} />
      </div>
    </ManagementDialog>}
  </div></div>
}
