import React from "react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, PanelHeader, errorMessage, useLoad } from "./ManagementUI"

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
    {data && <form className="settings-card" onSubmit={save}>
      <Field label="Allowed callback URLs" hint="One HTTPS URL per line, exactly as the app sends it.">
        <textarea className="management-input" rows={4} spellCheck={false} disabled={busy}
          placeholder="https://claude.ai/api/mcp/auth_callback" value={draft ?? data.callbacks.join("\n")}
          onChange={event => { setDraft(event.target.value); setSaved(false) }} />
      </Field>
      <footer className="settings-card-footer">
        {saved && <span className="management-muted" role="status">MCP client callbacks saved.</span>}
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save callbacks"}</Button>
      </footer>
    </form>}
  </section>
}
