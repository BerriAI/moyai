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
  const [url, setUrl] = React.useState(options.url ?? "")
  const [agentTemplate, setAgentTemplate] = React.useState(options.agentTemplate)
  const [apiKey, setApiKey] = React.useState("")
  const [clearApiKey, setClearApiKey] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [formError, setFormError] = React.useState("")

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setFormError("")
    setBusy(true)
    try {
      const input: A2AGatewayOptionsInput = {
        url: url.trim() || null,
        agentTemplate: agentTemplate.trim() || null,
        ...(clearApiKey ? { apiKey: null } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      }
      const next = await api.saveA2AGatewayOptions(input)
      setApiKey("")
      setClearApiKey(false)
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
      setApiKey("")
      setClearApiKey(false)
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
        <p className="management-muted">
          When set, delegation between bots is sent to this LiteLLM gateway as an A2A task
          (<code>POST &lt;url&gt;/a2a/&lt;agent&gt;</code>) so gateway policy, budgets and logging apply.
          Leave the URL empty to keep bot-to-bot delegation in-process.
        </p>
        <Field label="Gateway base URL">
          <input className="management-input" value={url} placeholder="https://litellm.example.com"
            onChange={e => { onEdit(); setUrl(e.target.value) }} />
        </Field>
        <Field label="Agent name template ({botId} is replaced with the target bot id)">
          <input className="management-input" value={agentTemplate} placeholder="moyai-{botId}"
            onChange={e => { onEdit(); setAgentTemplate(e.target.value) }} />
        </Field>
        <Field label="Gateway virtual key (encrypted at rest)">
          {options.hasApiKey && !clearApiKey && (
            <p className="management-muted">A gateway key is saved. Leave blank to keep it.</p>
          )}
          <input className="management-input" type="password" value={apiKey} autoComplete="off"
            placeholder={options.hasApiKey ? "Leave blank to keep the saved key…" : "sk-…"}
            onChange={e => { onEdit(); setClearApiKey(false); setApiKey(e.target.value) }} />
        </Field>
        {options.hasApiKey && (
          <label className="management-check">
            <input type="checkbox" checked={clearApiKey}
              onChange={e => { onEdit(); setClearApiKey(e.target.checked) }} />
            Clear the saved gateway key
          </label>
        )}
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
