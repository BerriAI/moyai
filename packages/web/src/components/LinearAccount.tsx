import React from "react"
import { Bot as BotIcon } from "lucide-react"
import type { Bot } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ApiError, api, type LinearInstallation, type LinearStatus } from "../v2-api"
import { CopyValue, ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import "./integrations.css"

const RESULTS: Record<string, string> = {
  connected: "Moyai is installed in Linear. Assign an issue to it or @mention it in a comment.",
  cancelled: "Linear install cancelled.",
  invalid: "That Linear install link expired. Try again.",
  failed: "Linear install failed. Check the server logs and the app's client secret.",
}

/**
 * Installs Moyai as an agent in Linear workspaces. Issues assigned to it, or
 * comments that @mention it, run as the chosen bot. Hidden when the server has
 * no Linear app configured.
 */
export function LinearAccess() {
  const [status, setStatus] = React.useState<LinearStatus | null>()
  const [failed, setFailed] = React.useState(false)
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  const [dialog, setDialog] = React.useState<{ install: true } | { edit: LinearInstallation }>()
  const [bots, setBots] = React.useState<Bot[]>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  // The install callback lands on /integrations?linear=<result>; show it once, then drop it from the URL.
  const [notice] = React.useState(() => {
    if (typeof window === "undefined") return ""
    const url = new URL(window.location.href)
    const result = url.searchParams.get("linear")
    if (!result) return ""
    url.searchParams.delete("linear")
    window.history.replaceState(window.history.state, "", url)
    return RESULTS[result] ?? ""
  })
  const formId = React.useId()

  React.useEffect(() => {
    let active = true
    setFailed(false)
    void api.linearStatus().then(result => { if (active) setStatus(result) })
      .catch(error => {
        if (!active) return
        if (error instanceof ApiError && error.status === 404) setStatus(null)
        else setFailed(true)
      })
    return () => { active = false }
  }, [retry])

  React.useEffect(() => {
    if (!dialog || bots) return
    void api.listBots("mine").then(result => setBots(result.bots.filter(bot => bot.enabled)))
      .catch(err => setError(errorMessage(err)))
  }, [dialog, bots])

  function open(next: typeof dialog) {
    setError("")
    setDialog(next)
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !dialog) return
    const botId = String(new FormData(event.currentTarget).get("botId") ?? "")
    setBusy(true)
    setError("")
    try {
      if ("edit" in dialog) {
        await api.setLinearBot(dialog.edit.organizationId, botId)
        setDialog(undefined)
        refresh()
      } else {
        window.location.assign((await api.installLinear(botId)).url)
      }
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function remove(item: LinearInstallation) {
    if (busy || !window.confirm(`Remove Moyai from ${item.organizationName}? Linear stops sending it issues.`)) return
    setBusy(true)
    try {
      await api.removeLinear(item.organizationId)
      refresh()
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  if (status === null || status?.available === false) return null
  const installations = status?.installations ?? []
  const editing = dialog && "edit" in dialog ? dialog.edit : undefined
  return <>
    <section className="management-row integration-access" aria-label="Linear">
      <BotIcon size={21} />
      <div className="management-row-copy">
        <h2>Linear</h2>
        <p role="status">{failed ? "Couldn’t check Linear." : !status ? "Checking Linear…"
          : notice || (installations.length
            ? "Assign an issue to Moyai or @mention it in a comment. Progress shows in the issue."
            : status.canManage ? "Install Moyai as an agent so your team can assign it issues."
              : "Ask an admin to install Moyai in Linear.")}</p>
      </div>
      {failed ? <Button variant="outline" onClick={refresh}>Retry</Button>
        : status?.canManage && <Button variant="outline" onClick={() => open({ install: true })}>
          {installations.length ? "Add workspace" : "Install in Linear"}</Button>}
    </section>
    {installations.map(item => <div className="management-row integration-access linear-installation" key={item.organizationId}>
      <span aria-hidden="true" />
      <div className="management-row-copy">
        <strong>{item.organizationName}</strong>
        <small>{item.botAvailable ? `Runs as ${item.botName}` : "Its bot is missing or disabled. Pick another bot."}</small>
      </div>
      {status?.canManage && <div className="management-actions">
        <Button variant="ghost" disabled={busy} onClick={() => open({ edit: item })}>Change bot</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void remove(item)}>Remove</Button>
      </div>}
    </div>)}
    {error && !dialog && <ErrorNotice>{error}</ErrorNotice>}
    <ManagementDialog open={!!dialog} onOpenChange={value => { if (!busy && !value) setDialog(undefined) }}
      title={editing ? `Change bot for ${editing.organizationName}` : "Install Moyai in Linear"}
      description={editing ? "New issues and mentions in this workspace run as this bot."
        : "Pick the bot that works Linear issues. Runs use its instructions, tools and your access."}
      footer={<Button form={formId} type="submit" disabled={busy || !bots?.length}>
        {busy ? "Working…" : editing ? "Save" : "Continue to Linear"}</Button>}>
      <form className="management-form" id={formId} onSubmit={submit}>
        <Field label="Bot">
          {bots?.length ? <select className="management-input" name="botId" required defaultValue={editing?.botId ?? bots[0].id}>
            {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select> : <p className="management-muted">{bots ? "Create a bot you own first." : "Loading bots…"}</p>}
        </Field>
        {!editing && status && <>
          <p className="management-muted">The Linear OAuth app needs these URLs, with Agent session events turned on.</p>
          <CopyValue label="Callback URL" value={status.redirectUrl} />
          <CopyValue label="Webhook URL" value={status.webhookUrl} />
        </>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  </>
}
