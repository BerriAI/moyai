import React from "react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"

export function SlackAccount() {
  const [app, setApp] = React.useState<Awaited<ReturnType<typeof api.slackBot>>>()
  const [open, setOpen] = React.useState(false)
  const [linked, setLinked] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => { void api.slackBot().then(setApp).catch(() => {}) }, [])
  if (!app?.bot) return null

  async function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    try {
      await api.linkSlack(String(form.get("code")), form.has("allowTools"))
      setOpen(false)
      setLinked(true)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  return <section className="integration-section-header">
    <div><h2>Slack · {app.workspace}</h2><p role="status">{linked ? "Account linked. " : ""}Message @{app.bot} to start a session. Send unlink in a DM to remove access.</p></div>
    <Button variant="outline" onClick={() => { setOpen(true); setError("") }}>Link Slack</Button>
    <ManagementDialog open={open} onOpenChange={setOpen} title="Link Slack"
      description={`Send link in a direct message to @${app.bot} in ${app.workspace}. Only use the code from your own DM. This lets your Slack account start sessions with your current Moyai sign-in.`}
      footer={<Button form="link-slack" type="submit" disabled={busy}>Link account</Button>}>
      <form className="management-form" id="link-slack" onSubmit={link}>
        <Field label="Private code"><input required type="password" name="code" autoComplete="off" /></Field>
        <label className="bot-enabled"><input type="checkbox" name="allowTools" /> Allow my Gateway MCP tools in direct messages</label>
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  </section>
}
