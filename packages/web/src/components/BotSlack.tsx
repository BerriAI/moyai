import React from "react"
import { useLocation, useNavigate } from "react-router"
import { Plus, Slack } from "lucide-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { slackManagerScopes, type Bot, type BotSlackStatus } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { appRouteUrl } from "../appRoute"
import { api } from "../v2-api"
import { CopyValue, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage, useLoad } from "./ManagementUI"
import { SlackAccess } from "./SlackAccount"

export const botSlackKey = (botId: string) => ["bot-slack", botId]

/** The bot's Slack app. Only its owner can read it. */
export function useBotSlack(bot: Bot | undefined, enabled: boolean) {
  const running = React.useRef(false)
  return useQuery({
    queryKey: botSlackKey(bot?.id ?? ""), enabled: enabled && !!bot,
    // The first read lets the server start a due app update. Once this visit has seen one running, reads only check on it.
    queryFn: async ({ signal }) => {
      const status = await api.botSlack(bot!.id, running.current, signal)
      running.current = !!status.migrating
      return status
    },
    refetchInterval: ({ state }) => state.data?.migrating ? 1000 : false,
  })
}

/** Whether this page load came back from Slack's approval page. */
export function returningFromSlack(search: string) {
  const params = new URLSearchParams(search)
  return params.has("bot_slack") || params.has("bot_slack_error")
}

/** What Slack's approval page sent back, read once and then dropped from the address. */
function useSlackReturn(sessionId: string) {
  const location = useLocation()
  const navigate = useNavigate()
  const [result] = React.useState(() => {
    const params = new URLSearchParams(location.search)
    return { connected: params.has("bot_slack"), error: params.get("bot_slack_error") ?? "" }
  })
  React.useEffect(() => {
    if (!returningFromSlack(location.search)) return
    navigate(appRouteUrl({ tab: "sessions", sessionId }, location, ["bot_slack", "bot_slack_error"]), { replace: true })
  }, [location, navigate, sessionId])
  return result
}

/** One button beside Settings: add the bot to Slack, then manage it there. */
export function BotSlackButton({ bot, sessionId }: { bot: Bot; sessionId: string }) {
  const queryClient = useQueryClient()
  const returned = useSlackReturn(sessionId)
  const query = useBotSlack(bot, true)
  const status = query.data
  const [open, setOpen] = React.useState(Boolean(returned.connected || returned.error))
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(returned.error)
  const refresh = () => queryClient.invalidateQueries({ queryKey: botSlackKey(bot.id) })
  async function connect(name?: string) {
    setBusy(true)
    setError("")
    try {
      const result = await api.addBotToSlack(bot.id, { sessionId, action: "install", ...(name && { name }) })
      // Slack asks for approval on its own page, then comes back to this chat.
      if ("url" in result) return window.location.assign(result.url)
      await refresh()
      setOpen(true)
    } catch (cause) {
      setError(errorMessage(cause))
      setOpen(true)
      await refresh()
    }
    setBusy(false)
  }
  const added = !!status?.name
  return <>
    <Button variant={added ? "ghost" : "outline"} size="sm" disabled={busy || query.isPending} aria-haspopup={added ? "dialog" : undefined}
      onClick={() => {
        setError("")
        if (added || !status?.available || !status.linked) setOpen(true)
        else void connect()
      }}><Slack /><span>{busy ? "Opening Slack…" : added ? "In Slack" : "Add to Slack"}</span></Button>
    {open && <SlackDialog bot={bot} status={status} busy={busy} error={error || (query.error && !status?.migrating ? errorMessage(query.error) : "")}
      onConnect={name => void connect(name)} onRefresh={refresh} onClose={() => { setError(""); setOpen(false) }} />}
  </>
}

function SlackDialog({ bot, status, busy, error, onConnect, onRefresh, onClose }: {
  bot: Bot; status?: BotSlackStatus; busy: boolean; error: string
  onConnect: (name?: string) => void; onRefresh: () => Promise<void>; onClose: () => void
}) {
  const [renaming, setRenaming] = React.useState(false)
  const name = status?.name || bot.name
  const ready = !!status?.name && !status.needsUpdate && !status.migrating
  // A finished rename shows the new name in place of the form.
  React.useEffect(() => setRenaming(false), [status?.name])
  return <ManagementDialog open title={status?.name ? "In Slack" : `Add ${bot.name} to Slack`} onOpenChange={open => { if (!open && !busy) onClose() }}
    onOpenAutoFocus={event => event.preventDefault()}>
    <div className="bot-slack">
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {!status ? !error && <p role="status">Checking Slack…</p>
        : !status.available ? <p>{status.workspaceId ? "Ask an admin to turn on HTTPS for Moyai first." : "Ask an admin to connect Slack to Moyai first."}</p>
        : !status.linked ? <><p>Link your Slack account first. You only do this once.</p><SlackAccess compact onLinked={() => void onRefresh()} /></>
        : !status.name ? <Button disabled={busy} onClick={() => onConnect()}>{busy ? "Opening Slack…" : "Try again"}</Button>
        : <>
          {status.needsUpdate && <div className="bot-slack-update"><p>{status.migrating ? "Updating in Slack…" : "This bot needs an update in Slack to keep working well there."}</p>
            {!status.migrating && <Button size="sm" disabled={busy} onClick={() => onConnect()}>{busy ? "Updating…" : "Update"}</Button>}</div>}
          <p>Tag <b>@{name}</b> in a channel to add it there, or DM it.</p>
          {ready && <SlackChannels botId={bot.id} />}
          {renaming ? <form className="bot-slack-rename" onSubmit={event => {
            event.preventDefault()
            const value = String(new FormData(event.currentTarget).get("name")).trim()
            if (value === name) setRenaming(false)
            else if (value) onConnect(value)
          }}>
            <Field label="Name in Slack"><input name="name" autoFocus required maxLength={35} pattern=".*\S.*" defaultValue={name} /></Field>
            <div className="management-actions"><Button type="submit" size="sm" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setRenaming(false)}>Cancel</Button></div>
          </form> : ready && <div className="bot-slack-links">
            <button type="button" onClick={() => setRenaming(true)}>Rename in Slack</button>
            <a target="_blank" rel="noreferrer" href={`https://slack.com/app_redirect?team=${encodeURIComponent(status.workspaceId!)}`}>Open {status.workspace || "Slack"}</a>
          </div>}
        </>}
      {error && status?.redirectUrl && !status.name && <details className="management-details">
        <summary>Slack rejected the redirect URL?</summary>
        <p>Ask your Slack app admin to save this exact address under OAuth &amp; Permissions → Redirect URLs
          and check the {slackManagerScopes.join(" and ")} user scopes. Then try again.</p>
        <CopyValue label="Bot redirect URL" value={status.redirectUrl} />
      </details>}
    </div>
  </ManagementDialog>
}

/** Public channels the bot is in, and a way to add more from here. */
function SlackChannels({ botId }: { botId: string }) {
  const { data, setData, refresh, error: loadError } = useLoad(React.useCallback(() => api.botSlackChoices(botId, "channels"), [botId]))
  const [adding, setAdding] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const [busy, setBusy] = React.useState<string>()
  const [error, setError] = React.useState("")
  const joined = data?.filter(room => room.joined) ?? []
  const term = search.trim().toLowerCase()
  const options = data?.filter(room => !room.joined && room.name.toLowerCase().includes(term)) ?? []
  async function join(id: string) {
    setBusy(id)
    setError("")
    try {
      await api.joinBotSlackChannel(botId, id)
      setData(rooms => rooms?.map(room => room.id === id ? { ...room, joined: true } : room))
      setAdding(false)
      setSearch("")
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(undefined) }
  }
  if (loadError) return <ErrorNotice>{loadError}<Button variant="ghost" size="sm" onClick={() => void refresh()}>Retry</Button></ErrorNotice>
  if (!data) return <p role="status">Loading channels…</p>
  return <div className="bot-slack-channels">
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {joined.length > 0 && <ul aria-label="Channels">{joined.map(room => <li key={room.id}>#{room.name}</li>)}</ul>}
    {!adding ? <button type="button" className="bot-slack-add" onClick={() => setAdding(true)}><Plus size={15} aria-hidden />Add a channel</button> : <>
      <SearchField value={search} onChange={setSearch} placeholder="Search public channels" />
      <div className="bot-slack-options">{options.slice(0, 50).map(room => <button type="button" key={room.id} disabled={!!busy} onClick={() => void join(room.id)}>
        <span>#{room.name}</span>{busy === room.id ? "Adding…" : <Plus size={15} aria-hidden />}</button>)}
        {!options.length && <p>No other public channels match. For a private channel, tag the bot there.</p>}</div>
    </>}
  </div>
}
