import React from "react"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SaveButton, SettingRow, SettingsGroup, errorMessage, useLoad } from "./ManagementUI"

/** Where hosted MCP clients, such as Claude Desktop, may return after a person approves them. */
export function McpCallbackSettings() {
  const { data, setData, error } = useLoad(api.mcpCallbacks)
  const [draft, setDraft] = React.useState<string>()
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!data) return
    setBusy(true)
    setSaveError("")
    setSaved(false)
    try {
      const callbacks = (draft ?? data.callbacks.join("\n")).split("\n").map(line => line.trim()).filter(Boolean)
      setData(await api.saveMcpCallbacks({ callbacks }))
      setDraft(undefined)
      setSaved(true)
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <section className="settings-section">
    <PanelHeader as="h2" title="MCP client callbacks"
      description="Apps on a person’s own computer and your AI gateway can already connect to Moyai over MCP. Add the callback URL of any other hosted app, such as Claude Desktop, that people may connect." />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading MCP client callbacks…</p>}
    {data && <form onSubmit={save}>
      <SettingsGroup footer={<>
        <span className="management-muted" role="status">{saved ? "MCP client callbacks saved." : ""}</span>
        <SaveButton dirty={draft !== undefined && draft !== data.callbacks.join("\n")} busy={busy} />
      </>}>
        <SettingRow stacked label="Allowed callback URLs" description="One HTTPS URL per line, exactly as the app sends it.">
          {ids => <textarea {...ids} className="management-input" rows={4} spellCheck={false} disabled={busy}
            placeholder="https://claude.ai/api/mcp/auth_callback" value={draft ?? data.callbacks.join("\n")}
            onChange={event => { setDraft(event.target.value); setSaved(false) }} />}
        </SettingRow>
      </SettingsGroup>
    </form>}
  </section>
}
