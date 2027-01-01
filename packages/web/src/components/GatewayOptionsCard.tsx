import React from "react"
import type { GatewayOptionsInput, GatewayOptionsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SaveButton, SettingRow, SettingSwitch, SettingsGroup, errorMessage, useLoad } from "./ManagementUI"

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

  const dirty = adminMcpEnabled !== options.adminMcpEnabled || requestTagsEnabled !== options.requestTagsEnabled
    || extraTagsText !== options.extraRequestTags.join(", ") || Boolean(loginRegistration.trim()) || clearRegistration

  return <form className="settings-section" onSubmit={save}>
    <PanelHeader as="h2" title={showLoginRegistration ? "LiteLLM Admin MCP, request tags and login registration" : "LiteLLM Admin MCP and request tags"} />
    {formError && <ErrorNotice>{formError}</ErrorNotice>}
    <SettingsGroup footer={<>
      <span role="status" className="management-muted">{saved}</span>
      {options.updatedAt && <Button type="button" variant="ghost" disabled={busy} onClick={() => void reset()}>Reset to defaults</Button>}
      <SaveButton dirty={dirty} busy={busy} />
    </>}>
      <SettingRow label="Enable gateway management tools"
        description={<>Starting next turn, users can manage models, keys and connectors in their own chats using their gateway permissions.
          Requires <code>/admin/mcp</code> on LiteLLM. Bots and automations are excluded.</>}>
        {ids => <SettingSwitch {...ids} checked={adminMcpEnabled} onCheckedChange={on => { onEdit(); setAdminMcpEnabled(on) }} />}
      </SettingRow>
      <SettingRow label={<>Send Moyai request tags (<code>x-litellm-tags</code>) to LiteLLM Gateway</>}>
        {ids => <SettingSwitch {...ids} checked={requestTagsEnabled} onCheckedChange={on => { onEdit(); setRequestTagsEnabled(on) }} />}
      </SettingRow>
      <SettingRow stacked label="Extra request tags (comma-separated)">
        {ids => <input {...ids} className="management-input" value={extraTagsText} placeholder="team:platform, env:prod"
          onChange={e => { onEdit(); setExtraTagsText(e.target.value) }} />}
      </SettingRow>
      {showLoginRegistration && <SettingRow stacked label="Static LiteLLM login registration JSON (optional, encrypted at rest)"
        description={options.hasLoginRegistration && !clearRegistration
          ? `Saved registration${options.loginRegistrationSummary
            ? `: issuer ${options.loginRegistrationSummary.issuer} (client ${options.loginRegistrationSummary.clientId})`
            : " is active."}`
          : undefined}>
        {ids => <textarea {...ids} className="management-input" rows={4} value={loginRegistration}
          placeholder={options.hasLoginRegistration ? "Leave blank to keep saved registration, or paste new JSON to replace…" : '{"gateway":"...","issuer":"...","authorize":"...","client_id":"...","callback":"..."}'}
          onChange={e => { onEdit(); setClearRegistration(false); setLoginRegistration(e.target.value) }} />}
      </SettingRow>}
      {showLoginRegistration && options.hasLoginRegistration && <SettingRow label="Clear saved static login registration" description="Fall back to dynamic discovery.">
        {ids => <SettingSwitch {...ids} checked={clearRegistration} onCheckedChange={on => { onEdit(); setClearRegistration(on) }} />}
      </SettingRow>}
    </SettingsGroup>
  </form>
}
