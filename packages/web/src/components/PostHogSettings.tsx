import React from "react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, PanelHeader, errorMessage, useLoad } from "./ManagementUI"

export function PostHogSettings() {
  const { data, setData, error } = useLoad(api.postHogSettings)
  const [draft, setDraft] = React.useState<{ enabled?: boolean; host?: string; key?: string }>({})
  const [removeKey, setRemoveKey] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const enabled = draft.enabled ?? data?.enabled ?? false

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!data) return
    setBusy(true)
    setSaveError("")
    setSaved(false)
    try {
      setData(await api.savePostHogSettings({
        enabled,
        host: draft.host ?? data.host,
        projectKey: !enabled && removeKey ? null : draft.key?.trim() || undefined,
      }))
      setDraft({})
      setRemoveKey(false)
      setSaved(true)
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  function update(next: typeof draft) {
    setDraft(current => ({ ...current, ...next }))
    setSaved(false)
  }

  return <section className="settings-section">
    <PanelHeader as="h2" title="PostHog feedback"
      description="When someone uses !flag in a web session or Slack thread, Moyai sends their comment, user and session identifiers, harness and model to your PostHog project. It does not send the session transcript or store feedback reports." />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading PostHog settings…</p>}
    {data && <form className="settings-card" onSubmit={save}>
      <label className="management-check">
        <input type="checkbox" checked={enabled} disabled={busy}
          onChange={event => { update({ enabled: event.target.checked }); setRemoveKey(false) }} />
        Send session feedback to PostHog
      </label>
      <div className="settings-form-grid">
        <Field label="PostHog host" hint="Use your project's HTTPS ingestion host.">
          <input className="management-input" type="url" value={draft.host ?? data.host} required disabled={busy}
            maxLength={2048} onChange={event => update({ host: event.target.value })} />
        </Field>
        <Field label="Project API key" hint={data.hasProjectKey ? "A key is saved. Leave blank to keep it." : "Use the project key, not a personal API key."}>
          <input className="management-input" type="password" autoComplete="new-password" value={draft.key ?? ""}
            required={enabled && !data.hasProjectKey} disabled={busy || removeKey} maxLength={512}
            onChange={event => update({ key: event.target.value })} />
        </Field>
      </div>
      {!enabled && data.hasProjectKey && <label className="management-check">
        <input type="checkbox" checked={removeKey} disabled={busy}
          onChange={event => { setRemoveKey(event.target.checked); setSaved(false) }} />
        Remove saved project key
      </label>}
      <footer className="settings-card-footer">
        {saved && <span className="management-muted" role="status">PostHog settings saved.</span>}
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save PostHog settings"}</Button>
      </footer>
    </form>}
  </section>
}
