import React from "react"
import type { GatewayOptionsInput, GatewayOptionsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, errorMessage, useLoad } from "./ManagementUI"

export function GatewayOptionsCard({ showLoginRegistration = true }: { showLoginRegistration?: boolean } = {}) {
  const { data: options, setData, error } = useLoad<GatewayOptionsView>(api.gatewayOptions)
  const [saved, setSaved] = React.useState("")
  if (error) return <ErrorNotice>{error}</ErrorNotice>
  if (!options) return <p role="status">Loading gateway options…</p>
  return <GatewayOptionsForm
    key={options.updatedAt ?? "defaults"}
    options={options}
    showLoginRegistration={showLoginRegistration}
    saved={saved}
    onEdit={() => setSaved("")}
    onChange={(next, message) => { setData(next); setSaved(message) }}
  />
}

function GatewayOptionsForm({ options, showLoginRegistration, saved, onEdit, onChange }: {
  options: GatewayOptionsView
  showLoginRegistration: boolean
  saved: string
  onEdit: () => void
  onChange: (next: GatewayOptionsView, message: string) => void
}) {
  const [adminMcpEnabled, setAdminMcpEnabled] = React.useState(options.adminMcpEnabled)
  const [requestTagsEnabled, setRequestTagsEnabled] = React.useState(options.requestTagsEnabled)
  const [extraTagsText, setExtraTagsText] = React.useState(options.extraRequestTags.join(", "))
  const [loginRegistration, setLoginRegistration] = React.useState("")
  const [clearRegistration, setClearRegistration] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [formError, setFormError] = React.useState("")

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setFormError("")
    setBusy(true)
    try {
      const extraRequestTags = extraTagsText
        .split(",")
        .map(tag => tag.trim())
        .filter(Boolean)
      const input: GatewayOptionsInput = {
        adminMcpEnabled,
        requestTagsEnabled,
        extraRequestTags,
        ...(showLoginRegistration
          ? (clearRegistration
              ? { loginRegistration: null }
              : loginRegistration.trim()
                ? { loginRegistration: loginRegistration.trim() }
                : {})
          : {}),
      }
      const next = await api.saveGatewayOptions(input)
      setLoginRegistration("")
      setClearRegistration(false)
      onChange(next, "Gateway options saved.")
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
      const next = await api.resetGatewayOptions()
      setLoginRegistration("")
      setClearRegistration(false)
      onChange(next, "Gateway options reset to defaults.")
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
        <h3 className="settings-card-title">LiteLLM Admin MCP</h3>
        <label className="management-check">
          <input type="checkbox" checked={adminMcpEnabled} aria-describedby="admin-mcp-help"
            onChange={e => { onEdit(); setAdminMcpEnabled(e.target.checked) }} />
          Enable gateway management tools
        </label>
        <p className="management-muted" id="admin-mcp-help">
          Starting next turn, users can manage models, keys and connectors in their own chats using their gateway permissions.
          Requires <code>/admin/mcp</code> on LiteLLM. Bots and automations are excluded.
        </p>
      </div>
    </div>
    <div className="settings-card">
      <div className="settings-card-body">
        <h3 className="settings-card-title">{showLoginRegistration ? "Request tags & login registration" : "Request tags"}</h3>
        <label className="management-check">
          <input type="checkbox" checked={requestTagsEnabled}
            onChange={e => { onEdit(); setRequestTagsEnabled(e.target.checked) }} />
          Send Moyai request tags (<code>x-litellm-tags</code>) to LiteLLM Gateway
        </label>
        <Field label="Extra request tags (comma-separated)">
          <input className="management-input" value={extraTagsText} placeholder="team:platform, env:prod"
            onChange={e => { onEdit(); setExtraTagsText(e.target.value) }} />
        </Field>
        {showLoginRegistration && (
          <>
            <Field label="Static LiteLLM login registration JSON (optional, encrypted at rest)">
              {options.hasLoginRegistration && !clearRegistration && (
                <p className="management-muted">
                  Saved registration
                  {options.loginRegistrationSummary
                    ? `: issuer ${options.loginRegistrationSummary.issuer} (client ${options.loginRegistrationSummary.clientId})`
                    : " is active."}
                </p>
              )}
              <textarea className="management-input" rows={4} value={loginRegistration}
                placeholder={options.hasLoginRegistration ? "Leave blank to keep saved registration, or paste new JSON to replace…" : '{"gateway":"...","issuer":"...","authorize":"...","client_id":"...","callback":"..."}'}
                onChange={e => { onEdit(); setClearRegistration(false); setLoginRegistration(e.target.value) }} />
            </Field>
            {options.hasLoginRegistration && (
              <label className="management-check">
                <input type="checkbox" checked={clearRegistration}
                  onChange={e => { onEdit(); setClearRegistration(e.target.checked) }} />
                Clear saved static login registration (fall back to dynamic discovery)
              </label>
            )}
          </>
        )}
      </div>
    </div>
    <div className="management-actions">
      <Button type="submit" disabled={busy}>Save gateway options</Button>
      {options.updatedAt && (
        <Button type="button" variant="outline" disabled={busy} onClick={() => void reset()}>
          Reset to defaults
        </Button>
      )}
      <span role="status" className="management-muted">{saved}</span>
    </div>
  </form>
}
