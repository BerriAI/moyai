import React from "react"
import { Slack } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"

interface SlackAccessProps {
  onSetup?: () => void
  allowToolChoice?: boolean
  compact?: boolean
}

export function SlackAccess({ onSetup, allowToolChoice, compact }: SlackAccessProps) {
  const [slack, setSlack] = React.useState<Awaited<ReturnType<typeof api.slackBot>>>()
  const [failed, setFailed] = React.useState(false)
  const [oauthFailed] = React.useState(() => new URLSearchParams(window.location.search).get("slack_account") === "failed")
  React.useEffect(() => {
    const url = new URL(window.location.href)
    if (!url.searchParams.has("slack_account")) return
    url.searchParams.delete("slack_account")
    window.history.replaceState(window.history.state, "", url)
  }, [])
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let active = true
    setFailed(false)
    void api.slackBot().then(result => { if (active) setSlack(result) })
      .catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [retry])

  if (slack?.bot && slack.workspace) return <SlackAccount
    key={`${slack.workspace}:${slack.bot}:${slack.account?.revision}`}
    bot={slack.bot} workspace={slack.workspace} linked={slack.linked} account={slack.account}
    allowToolChoice={allowToolChoice} compact={compact} oauthFailed={oauthFailed && retry === 0}
    onChange={() => { setSlack(undefined); refresh() }} />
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

function SlackAccount({ bot, workspace, linked, account, allowToolChoice, compact, onChange, oauthFailed }: SlackAccessProps & {
  bot: string; workspace: string; linked: boolean; oauthFailed: boolean; onChange: () => void
  account?: Awaited<ReturnType<typeof api.slackBot>>["account"]
}) {
  const [open, setOpen] = React.useState(oauthFailed)
  const [allowTools, setAllowTools] = React.useState(account?.allowTools ?? false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(oauthFailed ? "Couldn’t link Slack. Check your workspace or use a DM code." : "")
  const name = account?.displayName ? `@${account.displayName}` : account?.senderId
  const status = !account ? `Message @${bot} to start a session.`
    : !linked ? `Reconnect ${name} to use Slack.`
      : account.authorized ? `${name} · Channel access enabled` : `${name} · Profile linked`

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError("")
    try { await action() }
    catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const start = () => { setError(""); setOpen(true) }
  const authorize = () => run(async () => {
    const { url } = await api.authorizeSlack(Boolean(allowToolChoice && allowTools))
    window.location.assign(url)
  })
  const unlink = () => run(async () => {
    if (!account) return
    await api.unlinkSlack(account.senderId, account.revision)
    onChange()
  })
  function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const code = new FormData(event.currentTarget).get("code")
    void run(async () => {
      await api.linkSlack(String(code), Boolean(allowToolChoice && allowTools))
      onChange()
    })
  }

  return <>
    {compact
      ? <button onClick={start}><Slack size={16} />{linked ? "Slack linked" : "Link Slack"}</button>
      : <section className="management-row integration-access" aria-label="Slack">
          <Slack size={21} />
          <div className="management-row-copy">
            <h2>Slack · {workspace}</h2>
            <p role="status">{status}</p>
          </div>
          <Button variant="outline" onClick={start}>{linked ? "Manage" : account ? "Reconnect" : "Link Slack"}</Button>
        </section>}
    <ManagementDialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}
      title={account ? `${name} · ${workspace}` : `Link Slack · ${workspace}`}
      description={`Allow Moyai to read channels you belong to. Messages come from @${bot}.`}
      footer={<>
        {account && <Button variant="ghost" disabled={busy} onClick={unlink}>Unlink</Button>}
        <Button disabled={busy} onClick={authorize}>{account?.authorized ? "Reconnect in Slack" : "Continue in Slack"}</Button>
      </>}>
      <div className="management-form">
        {allowToolChoice && <label className="management-check">
          <input type="checkbox" checked={allowTools} onChange={event => setAllowTools(event.target.checked)} />
          Allow my Gateway MCP tools in direct messages
        </label>}
        {!account?.authorized && <details className="management-details">
          <summary>Link profile only with a DM code</summary>
          <form className="management-form" onSubmit={link}>
            <Field label={`Send “link” to @${bot} and paste your private code.`}>
              <input required type="password" name="code" autoComplete="off" />
            </Field>
            <Button variant="outline" type="submit" disabled={busy}>Link profile</Button>
          </form>
        </details>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </div>
    </ManagementDialog>
  </>
}
