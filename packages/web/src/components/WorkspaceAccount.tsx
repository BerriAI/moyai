import React from "react"
import { Slack, MessagesSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type WorkspaceProvider } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

interface WorkspaceAccessProps {
  provider?: WorkspaceProvider
  onSetup?: () => void
  allowToolChoice?: boolean
  compact?: boolean
}

export function WorkspaceAccess({ provider = "slack", onSetup, allowToolChoice, compact }: WorkspaceAccessProps) {
  const name = provider === "teams" ? "Teams" : "Slack"
  const Icon = provider === "teams" ? MessagesSquare : Slack
  const [status, setStatus] = React.useState<Awaited<ReturnType<typeof api.workspaceBot>>>()
  const [failed, setFailed] = React.useState(false)
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let active = true
    setFailed(false)
    void api.workspaceBot(provider).then(result => { if (active) setStatus(result) })
      .catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [retry, provider])

  if (status?.bot && status.workspace) return <WorkspaceAccount provider={provider} key={`${status.workspace}:${status.bot}`}
    bot={status.bot} workspace={status.workspace} initiallyLinked={status.linked}
    initialChannelTools={status.allowChannelTools} initialOrganization={status.allowOrganization}
    allowToolChoice={allowToolChoice} compact={compact} />
  if (status?.available === false) return null
  if (compact) return status && onSetup ? <button onClick={onSetup}><Icon size={16} />Connect {name}</button> : null

  return <section className="management-row integration-access" aria-label={name}>
    <Icon size={21} />
    <div className="management-row-copy">
      <h2>{name}</h2>
      <p>{failed ? `Couldn’t check ${name} access.` : !status ? "Checking access…"
        : onSetup ? `Start a session from a ${name} message.` : "Ask an admin to connect your workspace."}</p>
    </div>
    {failed ? <Button variant="outline" onClick={refresh}>Retry</Button>
      : status && onSetup && <Button variant="outline" onClick={onSetup}>Connect {name}</Button>}
  </section>
}

function WorkspaceAccount({ provider = "slack", bot, workspace, initiallyLinked, initialChannelTools, initialOrganization, allowToolChoice, compact }: WorkspaceAccessProps & {
  bot: string; workspace: string; initiallyLinked: boolean; initialChannelTools?: boolean; initialOrganization?: boolean
}) {
  const name = provider === "teams" ? "Teams" : "Slack"
  const Icon = provider === "teams" ? MessagesSquare : Slack
  const [open, setOpen] = React.useState(false)
  const [linked, setLinked] = React.useState(initiallyLinked)
  const [channelTools, setChannelTools] = React.useState(initialChannelTools)
  const [organization, setOrganization] = React.useState(initialOrganization)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const formId = React.useId()

  async function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError("")
    try {
      const enabled = Boolean(allowToolChoice && form.has("allowTools"))
      const { allowOrganization } = await api.linkWorkspace(provider, String(form.get("code")), enabled)
      setChannelTools(enabled)
      setOrganization(allowOrganization)
      setOpen(false)
      setLinked(true)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function update(changes: Parameters<typeof api.setWorkspacePreferences>[1]) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      await api.setWorkspacePreferences(provider, changes)
      if (changes.allowChannelTools !== undefined) setChannelTools(changes.allowChannelTools)
      if (changes.allowOrganization !== undefined) setOrganization(changes.allowOrganization)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const start = () => { setError(""); setOpen(true) }
  return <>
    {compact
      ? <button onClick={start}><Icon size={16} />{linked ? `${name} linked` : `Link ${name}`}</button>
      : <section className="management-row integration-access" aria-label={name}>
          <Icon size={21} />
          <div className="management-row-copy">
            <h2>{provider === "teams" ? workspace : `Slack · ${workspace}`}</h2>
            <p role="status">{linked ? "Account linked. " : ""}Message @{bot} to start a session.</p>
            {allowToolChoice && linked && channelTools !== undefined && <label className="management-check">
              <input type="checkbox" checked={channelTools} disabled={busy}
                onChange={e => void update({ allowChannelTools: e.target.checked })} />
              Use my tools and skills in channel sessions
            </label>}
            {error && !open && <ErrorNotice>{error}</ErrorNotice>}
          </div>
          <Button variant="outline" onClick={start}>{linked ? "Link another account" : `Link ${name}`}</Button>
        </section>}
    {!compact && linked && organization !== undefined && <div className="management-row">
      <div className="management-row-copy">
        <h2>Who can steer my {name} threads</h2>
        <p>{organization ? "Linked teammates in the channel can direct your session using your tools."
          : <>To add someone in one thread, reply <code>@{bot} allow @teammate</code>.</>}</p>
      </div>
      <SearchSelect compact label={`${name} steering`} disabled={busy}
        options={[{ value: "owner", label: "Only me" }, { value: "org", label: "Anyone in my organization" }]}
        value={organization ? "org" : "owner"} onChange={value => void update({ allowOrganization: value === "org" })} />
    </div>}
    <ManagementDialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }} title={`Link ${name}`}
      description={`Send “link” in a direct message to @${bot} in ${workspace}. Enter the code from your own DM to start sessions as you.`}
      footer={<Button form={formId} type="submit" disabled={busy}>{busy ? "Linking…" : "Link account"}</Button>}>
      <form className="management-form" id={formId} onSubmit={link}>
        <Field label="Private code"><input required type="password" name="code" autoComplete="off" /></Field>
        {allowToolChoice && <label className="management-check">
          <input type="checkbox" name="allowTools" defaultChecked /> Use my tools and skills for my DMs and channel requests
        </label>}
        <p className="management-muted">Send “unlink” in a DM to remove access.</p>
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  </>
}
