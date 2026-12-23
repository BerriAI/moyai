import React from "react"
import { Check } from "lucide-react"
import { connectorKey, type Bot, type GatewayMcpServer } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ApiError, api } from "../v2-api"
import { gatewayAction, useGatewayActions } from "./gatewayActions"
import { ConnectorIcon } from "./Mention"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import "./integrations.css"

/** A Linear workspace or Jira site that can mention Moyai. */
interface Place { id: string; name: string; botId: string | null; botName: string | null; botAvailable: boolean }
interface Status { canManage: boolean; installUrl?: string | null; places: Place[] }

const trackers = {
  linear: {
    name: "Linear", place: "workspace", mcpUrl: "https://mcp.linear.app/mcp",
    async status(): Promise<Status> {
      const { canManage, installations } = await api.linearStatus()
      return { canManage, places: installations.map(item => ({ ...item, id: item.organizationId, name: item.organizationName })) }
    },
    setBot: (id: string, botId: string) => api.setLinearBot(id, botId),
    remove: (id: string) => api.removeLinear(id),
  },
  jira: {
    name: "Jira", place: "site", mcpUrl: "https://mcp.atlassian.com/v2/mcp",
    async status(): Promise<Status> {
      const { canManage, installUrl, sites } = await api.jiraStatus()
      return { canManage, installUrl, places: sites.map((item, index) => ({ ...item, id: item.cloudId,
        name: hostOf(item.siteUrl ?? undefined) ?? (sites.length > 1 ? `Jira site ${index + 1}` : "Your Jira site") })) }
    },
    setBot: (id: string, botId: string) => api.setJiraBot(id, botId),
    remove: (id: string) => api.removeJira(id),
  },
} as const

const hostOf = (url?: string) => url && URL.canParse(url) ? new URL(url).host : undefined

/** The Linear callback lands on /integrations?linear=<result>. Read it once, then drop it from the URL. */
function takeResult(id: string) {
  if (typeof window === "undefined") return undefined
  const url = new URL(window.location.href)
  const result = url.searchParams.get(id)
  if (!result) return undefined
  url.searchParams.delete(id)
  window.history.replaceState(window.history.state, "", url)
  return result
}

const failures: Record<string, string> = {
  cancelled: "The install was cancelled.", invalid: "That install link expired. Try again.", failed: "The install failed. Try again.",
}

/**
 * One row and one setup for a tracker. Step 1 lets people mention Moyai there, using
 * Moyai's own app. Step 2 gives Moyai the tracker's tools through the AI gateway.
 */
export function TrackerAccess({ id, servers, onToolsChanged }: {
  id: keyof typeof trackers; servers: GatewayMcpServer[]; onToolsChanged: () => Promise<void>
}) {
  const tracker = trackers[id]
  const actions = useGatewayActions()?.mcp
  const [result] = React.useState(() => takeResult(id))
  const [status, setStatus] = React.useState<Status | null>()
  const [open, setOpen] = React.useState(!!result)
  const [bots, setBots] = React.useState<Bot[]>()
  const [botId, setBotId] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [asked, setAsked] = React.useState(false)
  const [changing, setChanging] = React.useState("")
  const [changeBot, setChangeBot] = React.useState("")
  const [error, setError] = React.useState(result && result !== "connected" ? failures[result] ?? failures.failed! : "")
  const [loadError, setLoadError] = React.useState("")

  const refresh = React.useCallback(async () => {
    try {
      setStatus(await trackers[id].status())
      setLoadError("")
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setStatus(null)
      else setLoadError(errorMessage(err))
    }
  }, [id])
  React.useEffect(() => { void refresh() }, [refresh])
  // Approvals happen in another tab, so check again when this one comes back.
  React.useEffect(() => {
    if (!open) return
    const check = () => { void refresh(); void onToolsChanged() }
    window.addEventListener("focus", check)
    return () => window.removeEventListener("focus", check)
  }, [open, refresh, onToolsChanged])
  React.useEffect(() => {
    if (!open || bots) return
    void api.listBots("mine").then(({ bots }) => setBots(bots.filter(bot => bot.enabled))).catch(err => setError(errorMessage(err)))
  }, [open, bots])

  if (status === null) return null
  const places = status?.places ?? []
  const waiting = places.find(place => !place.botId)
  const mentions = places.some(place => place.botId && place.botAvailable)
  // Gateways may omit a server's url, so fall back to matching the connector's name.
  const server = servers.find(item => hostOf(item.url) === hostOf(tracker.mcpUrl))
    ?? servers.find(item => connectorKey(item.name) === connectorKey(tracker.name))
  // "Connected" needs every signal the gateway gives: a missing authStatus alone does not mean signed in.
  const tools = !!server && (server.authStatus ?? "connected") === "connected"
    && server.userConnection !== "needed" && !server.needsOAuthClient
  const chosen = botId || bots?.[0]?.id || ""
  // The change select starts at the place's current bot, so saving untouched never rebinds it.
  const changeChoice = (place: Place) => (changeBot && bots?.some(bot => bot.id === changeBot) ? changeBot
    : bots?.some(bot => bot.id === place.botId) ? place.botId! : "") || bots?.[0]?.id || ""

  async function run(task: () => Promise<void>) {
    setBusy(true)
    setError("")
    try { await task() } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  const connectMentions = (target?: Place) => run(async () => {
    if (target) {
      await tracker.setBot(target.id, chosen)
      return refresh()
    }
    if (id === "linear") window.location.assign((await api.installLinear(chosen)).url)
    else if (status?.installUrl) window.open(status.installUrl, "_blank", "noopener")
  })
  const connectTools = () => run(async () => {
    if (!server) {
      const action = actions?.includes("create") ? "create" as const : "request" as const
      await gatewayAction({ group: "mcp", operation: { action, server: { server_name: tracker.name, url: tracker.mcpUrl, auth_type: "oauth2" } } })
      if (action === "request") return setAsked(true)
      await onToolsChanged()
      return
    }
    window.open(`/api/integrations/connectors/${encodeURIComponent(server.id)}/oauth/start`, "_blank", "noopener")
  })

  const canAdd = !!actions?.includes("create")
  return <>
    <section className="management-row integration-access" aria-label={tracker.name}>
      <ConnectorIcon name={tracker.name} />
      <div className="management-row-copy">
        <h2>{tracker.name}</h2>
        <p role="status">{!status ? loadError || `Checking ${tracker.name}…` : mentions
          ? tools ? `Mentions and ${tracker.name} tools are on.` : `Mentions are on. ${tracker.name} tools are off.`
          : tools ? `${tracker.name} tools are on. People can't mention Moyai yet.` : `Mention or assign Moyai on ${tracker.name} issues.`}</p>
      </div>
      {status ? <Button variant="outline" onClick={() => setOpen(true)}>{mentions || tools ? "Manage" : "Connect"}</Button>
        : loadError && <Button variant="outline" onClick={() => void refresh()}>Retry</Button>}
    </section>
    <ManagementDialog open={open} onOpenChange={next => { if (!busy) { setOpen(next); setError("") } }} title={tracker.name}
      description={mentions && tools ? "Both parts are on." : "Two quick approvals. There's nothing to create or paste."}>
      <ol className="tracker-steps">
        <Step number={1} done={mentions} title="Mention Moyai" text="People @mention or assign it on issues, and it replies there.">
          {!status?.canManage ? !mentions && <p className="management-muted">Ask a Moyai admin to turn this on.</p>
            // One connected place must not hide the way to finish or add another one.
            : (!mentions || waiting || id === "linear" || !!status.installUrl) && <>
              {bots && bots.length > 1 && <Field label="Bot that does the work">
                <select className="management-input" value={chosen} onChange={event => setBotId(event.target.value)}>
                  {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </select>
              </Field>}
              {bots?.length === 0 ? <p className="management-muted">Create a bot first. It does the work on these issues.</p>
                : <>
                  {/* Each waiting place is named, so an admin never binds a bot to a site they can't identify. */}
                  {places.filter(place => !place.botId).map(place => <p className="tracker-place" key={place.id}>
                    <span>{place.name}</span>
                    <Button variant="default" disabled={busy || !chosen} onClick={() => void connectMentions(place)}>Finish connecting {place.name}</Button>
                  </p>)}
                  {!waiting && <Button variant={mentions ? "outline" : "default"} disabled={busy || !chosen || (id === "jira" && !status.installUrl)} onClick={() => void connectMentions()}>
                    {mentions ? `Add another ${tracker.place}` : `Connect ${tracker.name}`}</Button>}
                </>}
            </>}
          {places.filter(place => place.botId).map(place => <React.Fragment key={place.id}>
            <p className="tracker-place">
              <span>{place.name}: {place.botAvailable ? place.botName : "bot unavailable"}</span>
              {status?.canManage && <span className="tracker-place-actions">
                <Button variant="ghost" disabled={busy} onClick={() => { setChanging(current => current === place.id ? "" : place.id); setChangeBot("") }}>Change bot</Button>
                <Button variant="ghost" disabled={busy} onClick={() => {
                  if (window.confirm(`Stop Moyai from answering in ${place.name}?`)) void run(async () => { await tracker.remove(place.id); await refresh() })
                }}>Disconnect</Button>
              </span>}
            </p>
            {changing === place.id && status?.canManage && (bots?.length ? <p className="tracker-place">
              <select className="management-input" aria-label={`Bot for ${place.name}`} value={changeChoice(place)} onChange={event => setChangeBot(event.target.value)}>
                {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </select>
              <Button disabled={busy || !changeChoice(place)} onClick={() => void run(async () => {
                await tracker.setBot(place.id, changeChoice(place))
                setChanging("")
                await refresh()
              })}>Save</Button>
            </p> : <p className="management-muted">Create a bot first. It does the work on these issues.</p>)}
          </React.Fragment>)}
        </Step>
        <Step number={2} done={tools} title={`${tracker.name} tools`} text="Moyai can search and update issues from any session, through your AI gateway.">
          {!tools && (asked ? <p className="management-muted" role="status">Sent to your gateway admin for approval.</p>
            : server?.needsOAuthClient ? <p className="management-muted">Set up {tracker.name}'s OAuth client in Connectors first, so people can sign in.</p>
            : server || actions?.includes("create") || actions?.includes("request")
              ? <Button variant={mentions ? "default" : "outline"} disabled={busy} onClick={() => void connectTools()}>
                {server ? `Sign in to ${tracker.name}` : canAdd ? `Add ${tracker.name} tools` : `Request ${tracker.name} tools`}</Button>
              : <p className="management-muted">Ask your gateway admin to add {tracker.name}.</p>)}
        </Step>
      </ol>
      {mentions && <p className="management-muted">Try it: comment <strong>@Moyai</strong> on any {tracker.name} issue.</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>
  </>
}

function Step({ number, done, title, text, children }: {
  number: number; done: boolean; title: string; text: string; children?: React.ReactNode
}) {
  return <li data-done={done || undefined}>
    <span aria-hidden="true">{done ? <Check size={14} /> : number}</span>
    <div>
      <strong>{title}{done && <small className="tracker-on">On</small>}</strong>
      <p>{text}</p>
      {children}
    </div>
  </li>
}
