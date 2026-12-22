import React from "react"
import { Trash2 } from "lucide-react"
import type { HindsightEntryView, HindsightSettingsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, Field, PanelHeader, errorMessage, useLoad } from "./ManagementUI"

export function HindsightSettings() {
  const { data: settings, setData, error } = useLoad<HindsightSettingsView>(["hindsight-settings"], api.hindsightSettings)
  const [userId, setUserId] = React.useState("")
  const [botId, setBotId] = React.useState("")
  const [url, setUrl] = React.useState("")
  const [token, setToken] = React.useState("")
  const [editing, setEditing] = React.useState<HindsightEntryView | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [formError, setFormError] = React.useState("")
  const [saved, setSaved] = React.useState("")

  function startEdit(entry: HindsightEntryView) {
    setEditing(entry)
    setUserId(entry.userId)
    setBotId(entry.botId)
    setUrl(entry.url)
    setToken("")
    setFormError("")
    setSaved("")
  }

  function clearForm() {
    setEditing(null)
    setUserId("")
    setBotId("")
    setUrl("")
    setToken("")
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setFormError("")
    setSaved("")
    setBusy(true)
    try {
      const next = await api.saveHindsightEntry({
        userId: userId.trim(),
        botId: botId.trim(),
        url: url.trim(),
        ...(token.trim() ? { token: token.trim() } : {}),
      })
      setData(next)
      setSaved(editing ? "Hindsight memory endpoint updated." : "Hindsight memory endpoint saved.")
      clearForm()
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function remove(entry: HindsightEntryView) {
    setFormError("")
    setSaved("")
    setBusy(true)
    try {
      const next = await api.deleteHindsightEntry(entry.userId, entry.botId)
      setData(next)
      if (editing?.userId === entry.userId && editing?.botId === entry.botId) clearForm()
      setSaved("Hindsight memory endpoint removed.")
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <section className="settings-section">
    <PanelHeader title="Memory (Hindsight)"
      description="Connect a Hindsight MCP memory bank to a specific user and bot. Bearer tokens are encrypted at rest and never displayed after saving.">
      {settings && settings.entries.length > 0 && (
        <span className="management-status active">{settings.entries.length} configured</span>
      )}
    </PanelHeader>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!settings && !error && <p className="loading-hint" role="status">Loading memory settings…</p>}
    {settings && <>
      {formError && <ErrorNotice>{formError}</ErrorNotice>}
      <form className="management-form" onSubmit={submit}>
        <div className="settings-card">
          <div className="settings-card-body">
            <h3 className="settings-card-title">{editing ? "Edit Hindsight endpoint" : "Add Hindsight endpoint"}</h3>
            <div className="settings-grid-2">
              <Field label="User ID">
                <input className="management-input" required value={userId} disabled={Boolean(editing)}
                  placeholder="user-..."
                  onChange={e => setUserId(e.target.value)} />
              </Field>
              <Field label="Bot ID">
                <input className="management-input" required value={botId} disabled={Boolean(editing)}
                  placeholder="bot-..."
                  onChange={e => setBotId(e.target.value)} />
              </Field>
            </div>
            <Field label="Hindsight MCP bank URL">
              <input className="management-input" required type="url" value={url}
                placeholder="https://hindsight.example.com/mcp/my-bank"
                onChange={e => setUrl(e.target.value)} />
            </Field>
            <Field label={editing ? "Bearer token (leave blank to keep existing)" : "Bearer token"}>
              <input className="management-input" type="password" required={!editing} value={token}
                placeholder={editing ? "••••••••" : "Enter bearer token"}
                onChange={e => setToken(e.target.value)} />
            </Field>
            <div className="management-actions">
              <Button type="submit" disabled={busy}>{editing ? "Update endpoint" : "Add endpoint"}</Button>
              {editing && (
                <Button type="button" variant="outline" disabled={busy} onClick={clearForm}>Cancel</Button>
              )}
              <span role="status" className="management-muted">{saved}</span>
            </div>
          </div>
        </div>
      </form>

      {settings.entries.length === 0 ? (
        <EmptyState title="No Hindsight memory banks configured"
          description="Add a user + bot mapping above to enable Hindsight MCP memory in private bot chats and automations." />
      ) : (
        <table className="settings-table">
          <thead>
            <tr>
              <th>User ID</th>
              <th>Bot ID</th>
              <th>Endpoint URL</th>
              <th>Token</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {settings.entries.map(entry => (
              <tr key={`${entry.userId}:${entry.botId}`}>
                <td><code>{entry.userId}</code></td>
                <td><code>{entry.botId}</code></td>
                <td><code>{entry.url}</code></td>
                <td>{entry.hasToken ? "Saved" : "Missing"}</td>
                <td className="settings-actions-cell">
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => startEdit(entry)}>
                    Edit
                  </Button>
                  <Button type="button" size="sm" variant="ghost" aria-label="Remove endpoint" disabled={busy}
                    onClick={() => void remove(entry)}>
                    <Trash2 size={14} />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>}
  </section>
}
