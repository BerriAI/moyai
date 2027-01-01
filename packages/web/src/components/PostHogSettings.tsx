import React from "react"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SaveButton, SettingRow, SettingSwitch, SettingsGroup, errorMessage, useLoad } from "./ManagementUI"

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
    {data && <form onSubmit={save}>
      <SettingsGroup footer={<>
        <span className="management-muted" role="status">{saved ? "PostHog settings saved." : ""}</span>
        <SaveButton dirty={removeKey || Object.keys(draft).length > 0} busy={busy} />
      </>}>
        <SettingRow label="Send session feedback to PostHog">
          {ids => <SettingSwitch {...ids} checked={enabled} disabled={busy}
            onCheckedChange={on => { update({ enabled: on }); setRemoveKey(false) }} />}
        </SettingRow>
        <SettingRow stacked label="PostHog host" description="Use your project's HTTPS ingestion host.">
          {ids => <input {...ids} className="management-input" type="url" value={draft.host ?? data.host} required disabled={busy}
            maxLength={2048} onChange={event => update({ host: event.target.value })} />}
        </SettingRow>
        <SettingRow label="Project API key" description={data.hasProjectKey ? "A key is saved. Leave blank to keep it." : "Use the project key, not a personal API key."}>
          {ids => <input {...ids} className="management-input" type="password" autoComplete="new-password" value={draft.key ?? ""}
            required={enabled && !data.hasProjectKey} disabled={busy || removeKey} maxLength={512}
            onChange={event => update({ key: event.target.value })} />}
        </SettingRow>
        {!enabled && data.hasProjectKey && <SettingRow label="Remove saved project key">
          {ids => <SettingSwitch {...ids} checked={removeKey} disabled={busy}
            onCheckedChange={on => { setRemoveKey(on); setSaved(false) }} />}
        </SettingRow>}
      </SettingsGroup>
    </form>}
  </section>
}
