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
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let active = true
    setFailed(false)
    void api.slackBot().then(result => { if (active) setSlack(result) })
      .catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [retry])

  if (slack?.bot && slack.workspace) return <SlackAccount key={`${slack.workspace}:${slack.bot}`}
    bot={slack.bot} workspace={slack.workspace} initiallyLinked={slack.linked} allowToolChoice={allowToolChoice} compact={compact} />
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

function SlackAccount({ bot, workspace, initiallyLinked, allowToolChoice, compact }: SlackAccessProps & { bot: string; workspace: string; initiallyLinked: boolean }) {
  const [open, setOpen] = React.useState(false)
  const [linked, setLinked] = React.useState(initiallyLinked)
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
      await api.linkSlack(String(form.get("code")), Boolean(allowToolChoice && form.has("allowTools")))
      setOpen(false)
      setLinked(true)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const start = () => { setError(""); setOpen(true) }
  return <>
    {compact
      ? <button onClick={start}><Slack size={16} />{linked ? "Slack linked" : "Link Slack"}</button>
      : <section className="management-row integration-access" aria-label="Slack">
          <Slack size={21} />
          <div className="management-row-copy">
            <h2>Slack · {workspace}</h2>
            <p role="status">{linked ? "Account linked. " : ""}Message @{bot} to start a session.</p>
          </div>
          <Button variant="outline" onClick={start}>{linked ? "Link another account" : "Link Slack"}</Button>
        </section>}
    <ManagementDialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }} title="Link Slack"
      description={`Send “link” in a direct message to @${bot} in ${workspace}. Enter the code from your own DM to start sessions as you.`}
      footer={<Button form={formId} type="submit" disabled={busy}>{busy ? "Linking…" : "Link account"}</Button>}>
      <form className="management-form" id={formId} onSubmit={link}>
        <Field label="Private code"><input required type="password" name="code" autoComplete="off" /></Field>
        {allowToolChoice && <label className="management-check"><input type="checkbox" name="allowTools" /> Allow my Gateway MCP tools in direct messages</label>}
        <p className="management-muted">Send “unlink” in a DM to remove access.</p>
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  </>
}
