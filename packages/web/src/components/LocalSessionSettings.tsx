import React from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { LocalSessionSettings as Settings } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, errorMessage, useLoad } from "./ManagementUI"

export function LocalSessionSettings() {
  const { data, setData, error } = useLoad(api.localSessionSettings)
  const [draft, setDraft] = React.useState<Partial<Settings>>({})
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const queries = useQueryClient()
  const settings = data && { ...data, ...draft }

  function update(next: Partial<Settings>) {
    setDraft(current => ({ ...current, ...next }))
    setSaved(false)
  }

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!settings) return
    setBusy(true)
    setSaveError("")
    try {
      setData(await api.saveLocalSessionSettings(settings))
      setDraft({})
      setSaved(true)
      // The composer in the desktop app shows or hides its button right away.
      void queries.invalidateQueries({ queryKey: ["computers"] })
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <section className="settings-section">
    <PanelHeader title="Local sessions"
      description="Let people run Claude Code and Codex on their own computers from the Moyai desktop app, with their own files and terminal. These sessions are private to the person who starts them." />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!settings && !error && <p role="status">Loading local session settings…</p>}
    {settings && <form className="settings-card" onSubmit={save}>
      <label className="management-check">
        <input type="checkbox" checked={settings.enabled} disabled={busy} onChange={event => update({ enabled: event.target.checked })} />
        Allow sessions on people’s own computers
      </label>
      <label className="management-check">
        <input type="checkbox" checked={settings.requireApproval} disabled={busy || !settings.enabled} onChange={event => update({ requireApproval: event.target.checked })} />
        Ask for approval before running tools and commands
      </label>
      <label className="management-check">
        <input type="checkbox" checked={settings.computerUse} disabled={busy || !settings.enabled} onChange={event => update({ computerUse: event.target.checked })} />
        Let sessions use the apps on the computer, and the Chrome tabs people choose
      </label>
      <p className="management-muted">{settings.enabled
        ? settings.requireApproval ? "People are asked before anything changes. Read-only commands, and anything their own Claude Code settings allow, can still run without asking. Always allow is hidden." : "The same approval mode applies as in cloud sessions. By default, commands run without asking."
        : "Turning this off disconnects every computer and stops its sessions from continuing. No files are removed."}</p>
      <footer className="settings-card-footer">
        {saved && <span className="management-muted" role="status">Local session settings saved.</span>}
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save local session settings"}</Button>
      </footer>
    </form>}
  </section>
}
