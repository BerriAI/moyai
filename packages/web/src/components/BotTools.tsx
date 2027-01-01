import React from "react"
import { ChevronRight } from "lucide-react"
import type { BotMcpAccess, GatewayMcpServer } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ConnectorIcon } from "./Mention"
import { ErrorNotice, SearchField } from "./ManagementUI"
import { useMcpCatalog } from "./useMcpCatalog"

type Selection = Exclude<BotMcpAccess, "all">

function LoadError({ error, refresh }: { error: string; refresh: () => void }) {
  return <ErrorNotice>{error} <Button type="button" size="sm" variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
}

function ConnectorTools({ server, selected, onChange }: {
  server: GatewayMcpServer; selected: string[]; onChange: (tools: string[]) => void
}) {
  const [expanded, setExpanded] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const needsConnection = server.userConnection === "needed"
  const { data, error, refresh } = useMcpCatalog(api.listGatewayTools, server.id, expanded && !needsConnection)
  const tools = data?.tools
  const search = query.trim().toLowerCase()
  const available = new Set(tools?.map(tool => tool.name))
  const visible = tools?.filter(tool => tool.name.toLowerCase().includes(search)) ?? []
  const visibleNames = search ? new Set(visible.map(tool => tool.name)) : available
  const missing = tools || needsConnection ? selected.filter(name => !available.has(name)) : []
  const checked = new Set(selected)
  const clear = (name: string) => onChange(selected.filter(tool => tool !== name))
  return <div className="bot-connector">
    <button type="button" className="bot-connector-heading" aria-expanded={expanded} disabled={needsConnection && !selected.length}
      onClick={() => setExpanded(!expanded)}>
      <ConnectorIcon {...server} /><span>{server.name}</span>
      <small>{needsConnection ? "Sign-in needed" : selected.length ? `${selected.length} selected` : "Choose tools"}</small>
      <ChevronRight size={16} aria-hidden />
    </button>
    {expanded && <div className="bot-tool-options">
      {error && <LoadError error={error} refresh={refresh} />}
      {!tools && !error && !needsConnection && <p className="management-muted" role="status">Loading tools…</p>}
      {tools && (tools.length ? <>
        <div className="management-actions">
          <SearchField placeholder="Search tools" value={query} onChange={setQuery} />
          <Button type="button" size="sm" variant="ghost" disabled={!visible.length}
            onClick={() => onChange([...new Set([...selected, ...visibleNames])])}>{search ? "Select shown" : "Select all"}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={!selected.some(name => visibleNames.has(name))}
            onClick={() => onChange(selected.filter(name => !visibleNames.has(name)))}>Clear</Button>
        </div>
        {visible.map(tool => <label key={tool.name} className="management-check" title={tool.description}>
          <input type="checkbox" checked={checked.has(tool.name)}
            onChange={event => event.target.checked ? onChange([...selected, tool.name]) : clear(tool.name)} />
          {tool.name}
        </label>)}
        {!visible.length && <p className="management-muted">No matching tools.</p>}
      </> : <p className="management-muted">No tools available.</p>)}
      {missing.map(name => <label key={name} className="management-check">
        <input type="checkbox" checked onChange={() => clear(name)} />{name} · Unavailable
      </label>)}
    </div>}
  </div>
}

function Connectors({ value, onChange }: { value: BotMcpAccess; onChange: (value: Selection) => void }) {
  const { data, error, refresh } = useMcpCatalog(api.listGatewayMcps, undefined)
  const [query, setQuery] = React.useState("")
  if (error) return <LoadError error={error} refresh={refresh} />
  if (!data) return <p role="status" className="management-muted">Loading connectors…</p>
  const servers = data.mcps
  const visible = servers.filter(server => server.name.toLowerCase().includes(query.trim().toLowerCase()))
  const selection = value === "all" ? [] : value
  const missing = selection.filter(entry => !servers.some(server => server.id === entry.serverId))
  function select(serverId: string, tools: string[]) {
    const others = selection.filter(entry => entry.serverId !== serverId)
    onChange(tools.length ? [...others, { serverId, tools }] : others)
  }
  return <>
    {servers.length > 5 && <SearchField value={query} onChange={setQuery} placeholder="Search connectors" />}
    <div className="bot-connectors">
      {visible.map(server => value === "all" ? <div className="bot-connector bot-connector-heading" key={server.id}>
        <ConnectorIcon {...server} /><span>{server.name}</span>
        <small>{server.userConnection === "needed" ? "Sign-in needed" : "All available tools"}</small>
      </div> : <ConnectorTools key={server.id} server={server}
        selected={selection.find(entry => entry.serverId === server.id)?.tools ?? []}
        onChange={tools => select(server.id, tools)} />)}
      {missing.map(entry => <div key={entry.serverId} className="management-toolbar">
        <span>Unavailable connector · {entry.tools.join(", ")}</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => select(entry.serverId, [])}>Remove</Button>
      </div>)}
      {!visible.length && <p className="management-muted">{servers.length ? "No matching connectors." : "Connect an MCP server in Connectors to choose its tools."}</p>}
    </div>
  </>
}

export function BotTools({ value, onChange, disabled, compact }: {
  value: BotMcpAccess; onChange: (value: BotMcpAccess) => void; disabled: boolean; compact?: boolean
}) {
  const [previous, setPrevious] = React.useState<Selection>([])
  const manual = value !== "all"
  const count = manual ? value.reduce((sum, entry) => sum + entry.tools.length, 0) : 0
  return <fieldset className="bot-tools" disabled={disabled} onKeyDown={event => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type === "search") event.preventDefault()
  }}>
    <div className="management-toolbar">
      <strong>MCP tools</strong>
      <div className="management-filters" role="group" aria-label="MCP tool access">
        <button type="button" aria-pressed={!manual} onClick={() => {
          if (manual) { setPrevious(value); onChange("all") }
        }}>All connected</button>
        <button type="button" aria-pressed={manual} onClick={() => { if (!manual) onChange(previous) }}>Manual</button>
      </div>
    </div>
    <div className="management-toolbar">
      <p className="management-muted" role="status">{!manual
        ? "It can use all your MCPs, including any you connect later."
        : count ? `${count} ${count === 1 ? "tool" : "tools"} selected.`
          : "No connectors selected yet. The bot can’t use any until you choose their tools."}</p>
      {count > 0 && <Button type="button" size="sm" variant="ghost" onClick={() => onChange([])}>Clear all</Button>}
    </div>
    <p className="management-muted">Connectors run on your sign-in, so the bot acts as you in each one it can use.</p>
    {(manual || !compact) && <Connectors value={value} onChange={onChange} />}
  </fieldset>
}
