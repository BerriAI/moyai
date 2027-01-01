import React from "react"
import type { A2AGatewayOptionsInput, A2AGatewayOptionsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SaveButton, SettingRow, SettingSwitch, SettingsGroup, errorMessage, useLoad } from "./ManagementUI"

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

  const dirty = enabled !== options.enabled || agentTemplate !== options.agentTemplate

  return <form className="settings-section" onSubmit={save}>
    <PanelHeader as="h2" title="Bot-to-bot A2A gateway" />
    {formError && <ErrorNotice>{formError}</ErrorNotice>}
    <SettingsGroup footer={<>
      <span role="status" className="management-muted">{saved}</span>
      {options.updatedAt && <Button type="button" variant="ghost" disabled={busy} onClick={() => void reset()}>Clear configuration</Button>}
      <SaveButton dirty={dirty} busy={busy} />
    </>}>
      <SettingRow label="Route bot-to-bot delegation through the AI Gateway"
        description="When on, Moyai registers enabled bots except incognito bots if the gateway allows it. Delegation requires the caller’s own gateway access. When off, bots delegate directly.">
        {ids => <SettingSwitch {...ids} checked={enabled} onCheckedChange={on => { onEdit(); setEnabled(on) }} />}
      </SettingRow>
      {enabled && <SettingRow stacked label="Agent name template ({botId} is replaced with the target bot id)">
        {ids => <input {...ids} className="management-input setting-input-short" value={agentTemplate} placeholder="moyai-{botId}"
          onChange={e => { onEdit(); setAgentTemplate(e.target.value) }} />}
      </SettingRow>}
    </SettingsGroup>
  </form>
}
