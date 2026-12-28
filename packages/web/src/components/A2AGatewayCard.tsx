import React from "react"
import type { A2AGatewayOptionsInput, A2AGatewayOptionsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, errorMessage, useLoad } from "./ManagementUI"

export function A2AGatewayCard() {
  const { data: options, setData, error } = useLoad<A2AGatewayOptionsView>(api.a2aGatewayOptions)
  const [saved, setSaved] = React.useState("")
  if (error) return <ErrorNotice>{error}</ErrorNotice>
  if (!options) return <p role="status">Loading A2A gateway options…</p>
  return <A2AGatewayForm
    key={options.updatedAt ?? "defaults"}
    options={options}
    saved={saved}
    onEdit={() => setSaved("")}
    onChange={(next, message) => { setData(next); setSaved(message) }}
  />
}

function A2AGatewayForm({ options, saved, onEdit, onChange }: {
  options: A2AGatewayOptionsView
  saved: string
  onEdit: () => void
  onChange: (next: A2AGatewayOptionsView, message: string) => void
}) {
  const [enabled, setEnabled] = React.useState(options.enabled)
  const [agentTemplate, setAgentTemplate] = React.useState(options.agentTemplate)
  const [busy, setBusy] = React.useState(false)
  const [formError, setFormError] = React.useState("")

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setFormError("")
    setBusy(true)
    try {
      const input: A2AGatewayOptionsInput = {
        enabled,
        agentTemplate: agentTemplate.trim() || null,
      }
      const next = await api.saveA2AGatewayOptions(input)
      onChange(next, "A2A gateway options saved.")
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function reset() {
    setFormError("")
    setBusy(true)
    try {
      const next = await api.resetA2AGatewayOptions()
      onChange(next, "A2A gateway options cleared.")
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <form className="management-form" onSubmit={save}>
    {formError && <ErrorNotice>{formError}</ErrorNotice>}
    <div className="settings-card">
      <div className="settings-card-body">
        <h3 className="settings-card-title">Bot-to-bot A2A gateway</h3>
        <label className="management-check">
          <input type="checkbox" checked={enabled} onChange={e => { onEdit(); setEnabled(e.target.checked) }} />
          Route bot-to-bot delegation through the AI Gateway
        </label>
        <p className="management-muted">
          Uses the caller’s existing gateway credentials. If the caller has no personal gateway access,
          delegation fails instead of using a shared key. When off, bots delegate directly.
        </p>
        {enabled && <Field label="Agent name template ({botId} is replaced with the target bot id)">
          <input className="management-input" value={agentTemplate} placeholder="moyai-{botId}"
            onChange={e => { onEdit(); setAgentTemplate(e.target.value) }} />
        </Field>}
      </div>
    </div>
    <div className="management-actions">
      <Button type="submit" disabled={busy}>Save A2A gateway</Button>
      {options.updatedAt && (
        <Button type="button" variant="outline" disabled={busy} onClick={() => void reset()}>
          Clear configuration
        </Button>
      )}
      <span role="status" className="management-muted">{saved}</span>
    </div>
  </form>
}
