import React from "react"
import { Slack } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

interface SlackAccessProps {
  onSetup?: () => void
  onLinked?: () => void
  allowToolChoice?: boolean
  compact?: boolean
}

export function SlackAccess({ onSetup, onLinked, allowToolChoice, compact }: SlackAccessProps) {
  const [slack, setSlack] = React.useState<Awaited<ReturnType<typeof api.slackBot>>>()
  const [failed, setFailed] = React.useState(false)
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let active = true
    setFailed(false)
    void api.slackBot().then(result => { if (active) setSlack(result) })
      .catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [retry])

  if (slack?.bot && slack.workspace) return <SlackAccount key={`${slack.workspace}:${slack.bot}`}
    bot={slack.bot} workspace={slack.workspace} initiallyLinked={slack.linked}
    initialChannelTools={slack.allowChannelTools} initialOrganization={slack.allowOrganization}
    allowToolChoice={allowToolChoice} compact={compact} onLinked={onLinked} />
  if (slack?.available === false) return null
  if (compact) return slack && onSetup ? <button onClick={onSetup}><Slack size={16} />Connect Slack</button> : null

  return <section className="management-row integration-access" aria-label="Slack">
    <Slack size={21} />
    <div className="management-row-copy">
      <h2>Slack</h2>
      <p>{failed ? "Couldn’t check Slack access." : !slack ? "Checking access…"
        : onSetup ? "Start a session from a Slack message." : "Ask an admin to connect your workspace."}</p>
    </div>
    {failed ? <Button variant="outline" onClick={refresh}>Retry</Button>
      : slack && onSetup && <Button variant="outline" onClick={onSetup}>Connect Slack</Button>}
  </section>
}

function SlackAccount({ bot, workspace, initiallyLinked, initialChannelTools, initialOrganization, allowToolChoice, compact, onLinked }: SlackAccessProps & {
  bot: string; workspace: string; initiallyLinked: boolean; initialChannelTools?: boolean; initialOrganization?: boolean
}) {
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
      const { allowOrganization } = await api.linkSlack(String(form.get("code")), enabled)
      setChannelTools(enabled)
      setOrganization(allowOrganization)
      setOpen(false)
      setLinked(true)
      onLinked?.()
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function update(changes: Parameters<typeof api.setSlackPreferences>[0]) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      await api.setSlackPreferences(changes)
      if (changes.allowChannelTools !== undefined) setChannelTools(changes.allowChannelTools)
      if (changes.allowOrganization !== undefined) setOrganization(changes.allowOrganization)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const start = () => { setError(""); setOpen(true) }
  return <>
    {compact
      ? <button onClick={start}><Slack size={16} />{linked ? "Slack linked" : "Link Slack"}</button>
      : <section aria-label="Slack">
          <div className="management-row integration-access">
            <Slack size={21} />
            <div className="management-row-copy">
              <h2>Slack · {workspace}</h2>
              <p role="status">{linked ? "Account linked. " : ""}Message @{bot} to start a session.</p>
              {allowToolChoice && linked && channelTools !== undefined && <label className="management-check">
                <input type="checkbox" checked={channelTools} disabled={busy}
                  onChange={e => void update({ allowChannelTools: e.target.checked })} />
                Use my tools and skills in channel sessions
              </label>}
              {error && !open && <ErrorNotice>{error}</ErrorNotice>}
            </div>
            <Button variant="outline" onClick={start}>{linked ? "Link another account" : "Link Slack"}</Button>
          </div>
          {linked && organization !== undefined && <div className="management-row integration-access">
            <div className="management-row-copy">
              <h2>Who can steer my Slack threads</h2>
              <p>{organization ? "Linked teammates in the channel can open your session in Moyai and direct it using your tools."
                : <>To add someone in one thread, reply <code>@{bot} allow @teammate</code>.</>}</p>
            </div>
            <SearchSelect compact label="Slack steering" disabled={busy}
              options={[{ value: "owner", label: "Only me" }, { value: "org", label: "Anyone in my organization" }]}
              value={organization ? "org" : "owner"} onChange={value => void update({ allowOrganization: value === "org" })} />
          </div>}
        </section>}
    <ManagementDialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }} title="Link Slack"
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
