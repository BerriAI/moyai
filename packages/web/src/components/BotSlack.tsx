import React from "react"
import { useLocation, useNavigate } from "react-router"
import { Check, Pencil, Slack } from "lucide-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { slackManagerScopes, type Bot, type BotSlackAccess, type BotSlackSetup, type BotSlackStatus } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { appRouteUrl } from "../appRoute"
import { api } from "../v2-api"
import { CopyValue, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage, useLoad } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"
import { SlackAccess } from "./SlackAccount"

const pickers = {
  join: "Select channels",
  allowedChannels: "Allowed channels",
  members: "Share with workspace members",
}
type Picker = keyof typeof pickers

function SlackRow({ step, done, title, description, children }: {
  step?: number; done?: boolean; title: string; description: React.ReactNode; children?: React.ReactNode
}) {
  return <div className="bot-slack-row">
    {step && <span className="bot-slack-step" data-complete={done}>
      {done ? <Check size={15} aria-label="Complete" /> : step}
    </span>}
    <div className="bot-slack-copy"><h4>{title}</h4><p>{description}</p></div>
    {children}
  </div>
}

export function BotSlack({ bot, sessionId }: { bot: Bot; sessionId: string }) {
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(() => new URLSearchParams(location.search).get("bot_slack_error") || "")
  const [picker, setPicker] = React.useState<Picker>()
  const queryKey = ["bot-slack", bot.id]
  const running = React.useRef(false)
  const query = useQuery({
    queryKey,
    // Opening the tab lets the server start a due app update. Once this visit has seen one running, fetches only check on it.
    queryFn: async ({ signal }) => {
      const status = await api.botSlack(bot.id, running.current, signal)
      running.current = !!status.migrating
      return status
    },
    refetchInterval: ({ state }) => state.data?.migrating && !busy && !picker ? 1000 : false,
  })
  const status = query.data
  const refresh = () => queryClient.invalidateQueries({ queryKey })
  const [rename, setRename] = React.useState(false)
  React.useEffect(() => {
    const params = new URLSearchParams(location.search)
    if (!params.has("bot_slack_error") && !params.has("bot_slack")) return
    const back = appRouteUrl({ tab: "sessions", sessionId }, location, ["bot_slack", "bot_slack_error"])
    navigate(back, { replace: true })
  }, [location, navigate, sessionId])

  const access = status?.access
  const name = status?.name || bot.name
  const ready = !!access && !status?.needsUpdate && !status.migrating
  const shared = access?.members.length ?? 0
  const allowed = access?.allowedChannels.length ?? 0
  const ownerOnly = access?.audience === "owner"
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError("")
    try { await action() }
    catch (cause) { setError(errorMessage(cause)); await refresh() }
    finally { setBusy(false) }
  }
  async function connect(action: BotSlackSetup["action"], name?: string) {
    const result = await api.addBotToSlack(bot.id, { sessionId, action, name })
    if ("url" in result) return window.location.assign(result.url)
    setRename(false)
    await refresh()
  }
  async function save(next: BotSlackAccess) {
    const access = await api.saveBotSlackAccess(bot.id, next)
    queryClient.setQueryData<BotSlackStatus>(queryKey, current => current && { ...current, access })
    // A status read that started before the save would put the old access back, so it is replaced.
    if (queryClient.isFetching({ queryKey })) void refresh()
  }
  // While an app update runs, the check repeats every second, so one failed check is not worth showing.
  const failure = error || (query.error && !status?.migrating ? errorMessage(query.error) : "")
  const review = <button className="bot-slack-link" onClick={() => setPicker("members")} disabled={!access || busy}>Review access</button>
  const authorization = !status?.available ? status?.workspaceId ? "Ask an admin to enable HTTPS for Moyai." : "Ask an admin to connect Slack in Settings."
    : !status.linked ? "Link your Slack account to continue." : "Allow Moyai to create and install Slack apps."
  return <section className="bot-slack" aria-label="Slack settings">
    <header><h3>Slack</h3><p>{status?.needsUpdate ? `Update @${name} to enable DMs, thread replies and channel selection.`
      : `Message @${name} directly or mention it in a channel.`}</p></header>
    {failure && !rename && <ErrorNotice>{failure}<Button variant="ghost" size="sm" onClick={() => { setError(""); void refresh() }}>Refresh</Button></ErrorNotice>}
    {!status && !failure && <p className="loading-hint" role="status">Checking Slack connection…</p>}
    {status && <>
      <div className="bot-slack-card">
        <SlackRow step={1} done={status.authorized} title="Add authorization" description={authorization}>
          {status.available && !status.linked ? <SlackAccess compact onLinked={refresh} />
            : !status.authorized && <Button variant="outline" disabled={!status.available || busy}
              onClick={() => void run(() => connect("authorize"))}>Authorize</Button>}
        </SlackRow>
        <SlackRow step={2} done={!!status.name} title="Add to Slack" description={status.name ? <>
          Installed in <a target="_blank" rel="noreferrer" href={`https://slack.com/app_redirect?team=${encodeURIComponent(status.workspaceId!)}`}>{status.workspace}</a>
        </> : `Install @${name}${status.workspace ? ` in ${status.workspace}` : " as its own Slack app"}.`}>
          {ready ? <Button variant="outline" disabled={!status.authorized || busy} aria-label={`Edit Slack name, ${name}`}
            onClick={() => { setError(""); setRename(true) }}>{name}<Pencil size={14} /></Button>
            : <Button variant="outline" disabled={!status.authorized || busy || status.migrating || !status.available}
              onClick={() => void run(() => connect("install"))}><Slack size={15} />{status.migrating ? "Updating…" : busy ? "Connecting…" : status.needsUpdate ? "Update app" : "Add to Slack"}</Button>}
        </SlackRow>
        <SlackRow step={3} done={status.hasJoined} title="Select channels" description="Add the bot to specific channels.">
          <Button variant="outline" disabled={!ready || busy} onClick={() => setPicker("join")}>Select channels</Button>
        </SlackRow>
        <SlackRow step={4} done={shared > 0 && !ownerOnly} title="Share with workspace members"
          description={shared ? `${shared} ${shared === 1 ? "member" : "members"} selected${ownerOnly ? " · Only you can message" : ""}` : "Only you can use this bot until you share it."}>
          <Button variant="outline" disabled={!access || busy} onClick={() => setPicker("members")}>Choose</Button>
        </SlackRow>
      </div>
      {status.available && !status.authorized && status.redirectUrl && <details className="management-details">
        <summary>Slack rejected the redirect URL?</summary>
        <p>Ask your Slack app admin to save this exact address under OAuth &amp; Permissions → Redirect URLs
          and check the {slackManagerScopes.join(" and ")} user scopes. Then retry authorization.</p>
        <CopyValue label="Bot redirect URL" value={status.redirectUrl} />
      </details>}
      <h3>Permissions</h3>
      <div className="bot-slack-card">
        <SlackRow title="Who can message" description={<>{ownerOnly ? "Only you can DM or mention this bot." : "Only people you share with can DM the bot, mention it or continue their threads."} {review}</>}>
          <SearchSelect compact label="Who can message" disabled={!access || busy} value={access?.audience ?? "shared"}
            options={[{ value: "shared", label: "People with access" }, { value: "owner", label: "Only me" }]}
            onChange={audience => { if (access) void run(() => save({ ...access, audience })) }} />
        </SlackRow>
      </div>
      <div className="bot-slack-card">
        <SlackRow title="Allowed channels" description={allowed ? `${allowed} public ${allowed === 1 ? "channel" : "channels"} allowed without an invite.` : "Choose where this bot can join without an explicit /invite."}>
          <Button variant="outline" disabled={!ready || busy} onClick={() => setPicker("allowedChannels")}>Choose</Button>
        </SlackRow>
      </div>
      <h3>Examples</h3>
      <div className="bot-slack-examples"><p><Slack size={16} /><strong>Thread</strong> #frontend</p>
        <p><span>@{name}</span> What changed in the latest release?</p></div>
    </>}
    {picker && access && <SlackPicker botId={bot.id} kind={picker} access={access} save={save}
      onClose={() => { setPicker(undefined); void refresh() }} />}
    {rename && <ManagementDialog open title="Edit Slack name" onOpenChange={open => { if (!busy) setRename(open) }}>
      <form className="management-form" onSubmit={event => {
        event.preventDefault()
        const value = String(new FormData(event.currentTarget).get("name")).trim()
        if (value) void run(() => connect("install", value))
      }}>
        <Field label="Slack display name"><input name="name" required maxLength={35} pattern=".*\S.*" defaultValue={name} /></Field>
        {failure && <ErrorNotice>{failure}</ErrorNotice>}
        <Button disabled={busy} type="submit">{busy ? "Saving…" : "Save name"}</Button>
      </form>
    </ManagementDialog>}
  </section>
}

function SlackPicker({ botId, kind, access, save, onClose }: {
  botId: string; kind: Picker; access: BotSlackAccess; save: (next: BotSlackAccess) => Promise<void>
  onClose: () => void
}) {
  const members = kind === "members"
  const joining = kind === "join"
  const { data, setData, refresh, error: loadError } = useLoad(
    ["bot-slack-choices", botId, members ? "members" : "channels"], () => api.botSlackChoices(botId, members ? "members" : "channels"))
  const [selected, setSelected] = React.useState<string[]>(joining ? [] : access[kind])
  const [search, setSearch] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const newChannels = joining && selected.some(id => !access.allowedChannels.includes(id))
  async function submit() {
    setBusy(true)
    setError("")
    try {
      if (!joining) await save({ ...access, [kind]: selected })
      else {
        if (newChannels) await save({ ...access, allowedChannels: [...new Set([...access.allowedChannels, ...selected])] })
        for (const channel of selected) {
          await api.joinBotSlackChannel(botId, channel)
          setData(items => items?.map(item => item.id === channel ? { ...item, joined: true } : item))
          setSelected(previous => previous.filter(id => id !== channel))
        }
      }
      onClose()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  const description = members ? "Share this bot in Slack with people who link their Moyai account. Each person gets their own conversation."
    : joining ? "Selected channels will be allowed and joined. For private channels, invite the bot in Slack."
      : "Allow the bot to join these public channels without an invite. Removing permission keeps existing memberships."
  // A previously selected member or channel may disappear from Slack's directory.
  // Keep its ID visible so the owner can still revoke access.
  const options = React.useMemo<typeof data>(() => {
    if (joining || (!data && !loadError)) return data
    const known = new Set(data?.map(item => item.id))
    const missing = access[kind].filter(id => !known.has(id)).map(id => ({ id, name: id }))
    return [...missing, ...data ?? []]
  }, [data, access, kind, joining, loadError])
  const choices = options?.filter(item => `${item.name} ${item.id}`.toLowerCase().includes(search.trim().toLowerCase()))
  return <ManagementDialog open title={pickers[kind]} description={description} onOpenChange={open => { if (!open && !busy) onClose() }}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button disabled={!options?.length || busy || (joining && !selected.length)} onClick={() => void submit()}>
        {busy ? "Saving…" : joining ? newChannels ? "Allow and join" : "Join channels" : "Save"}
      </Button>
    </>}>
    <div className="bot-slack-picker">
      <SearchField value={search} onChange={setSearch} placeholder={members ? "Search members" : "Search channels"} />
      {loadError ? <ErrorNotice>{loadError}<Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
        : !choices ? <p role="status">Loading Slack {members ? "members" : "channels"}…</p>
          : !choices.length && <p>No matches</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div>{choices?.map(item => {
        const joined = joining && item.joined
        return <label key={item.id} className="management-check">
          <input type="checkbox" disabled={busy || joined} checked={joined || selected.includes(item.id)}
            onChange={e => setSelected(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />
          {members ? item.name : `#${item.name}`}<small>{members && item.id !== item.name ? item.id : joined ? "Joined" : ""}</small>
        </label>
      })}</div>
    </div>
  </ManagementDialog>
}
