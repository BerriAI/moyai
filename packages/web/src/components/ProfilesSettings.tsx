import React from "react"
import { Plus } from "lucide-react"
import { modelAvailableForHarness, profileNamePattern, type HarnessEntry, type SessionProfile, type SessionProfiles } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem } from "../v2-api"
import { modelAfterHarnessChange, modelLabel } from "../modelSelection"
import { HarnessLogo } from "./HarnessLogo"
import { EmptyState, ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { ModelLogo } from "./ModelLogo"
import { SearchSelect } from "./SearchSelect"

export function ProfilesSettings({ profiles, loadError, onChanged, onRetry, harnesses, models, modelsError }: {
  profiles?: SessionProfiles
  loadError: string
  onChanged: (profiles: SessionProfiles) => void
  onRetry: () => void
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsError: string
}) {
  const [editing, setEditing] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<string | null>(null)
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const entries = Object.entries(profiles ?? {}).sort(([a], [b]) => a.localeCompare(b, "en"))

  async function change(action: () => Promise<{ profiles: SessionProfiles }>) {
    setBusy(true)
    setError("")
    try {
      onChanged((await action()).profiles)
      setEditing(null)
      setDeleting(null)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  return <section className="settings-section">
    <header className="management-heading">
      <div><h2>Session presets</h2><p>Save a harness and model together to use as your default or pick from the composer or Slack.</p></div>
      <Button disabled={!profiles || busy} onClick={() => { setError(""); setEditing("") }}><Plus size={14} /> New preset</Button>
    </header>
    {loadError && <><ErrorNotice>{loadError}</ErrorNotice><Button variant="outline" onClick={onRetry}>Retry</Button></>}
    {!profiles && !loadError && <p role="status">Loading presets…</p>}
    {profiles && <>
      <p className="management-muted">{entries.length} {entries.length === 1 ? "preset" : "presets"}</p>
      {entries.length === 0 ? <EmptyState title="No presets yet" description="Create a preset to reuse your favorite harness and model." /> :
        <div className="settings-card">
          <table className="settings-table">
            <thead><tr><th>Name</th><th>Harness</th><th>Model</th><th>Actions</th></tr></thead>
            <tbody>{entries.map(([name, profile]) => <tr key={name}>
              <td><strong>{name}</strong></td>
              <td><div className="settings-person"><HarnessLogo harnessId={profile.harnessId} size={15} />
                {harnesses.find(harness => harness.id === profile.harnessId)?.name ?? profile.harnessId}</div></td>
              <td className="settings-muted-cell">{modelLabel(profile.modelId)}</td>
              <td><Button variant="ghost" size="sm" aria-label={`Edit ${name}`} disabled={busy}
                onClick={() => { setError(""); setEditing(name) }}>Edit</Button>
              <Button variant="ghost" size="sm" aria-label={`Delete ${name}`} disabled={busy}
                onClick={() => { setError(""); setDeleting(name) }}>Delete</Button></td>
            </tr>)}</tbody>
          </table>
        </div>}
    </>}
    {editing !== null && <ProfileEditor name={editing} profile={editing ? profiles?.[editing] : undefined}
      profiles={profiles ?? {}} harnesses={harnesses} models={models} modelsError={modelsError} busy={busy} error={error}
      onClose={() => setEditing(null)} onSave={(name, profile) => change(() => api.saveProfile(name, profile))} />}
    {deleting !== null && <ManagementDialog open onOpenChange={open => { if (!open && !busy) setDeleting(null) }}
      title={`Delete preset ${deleting}?`} description="This removes the preset from the web and Slack."
      footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setDeleting(null)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void change(() => api.deleteProfile(deleting))}>Delete preset</Button>
      </>}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
  </section>
}

function ProfileEditor({ name, profile, profiles, harnesses, models, modelsError, busy, error, onClose, onSave }: {
  name: string
  profile?: SessionProfile
  profiles: SessionProfiles
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsError: string
  busy: boolean
  error: string
  onClose: () => void
  onSave: (name: string, profile: SessionProfile) => Promise<void>
}) {
  const formId = React.useId()
  const [nameInput, setNameInput] = React.useState(name)
  const [harnessId, setHarnessId] = React.useState(profile?.harnessId ?? "")
  const [modelId, setModelId] = React.useState(profile?.modelId ?? "")
  const [validation, setValidation] = React.useState("")
  const validHarness = harnesses.some(harness => harness.id === harnessId)
  const offered = models.filter(model => modelAvailableForHarness(model, harnessId))
  const validModel = offered.some(model => model.id === modelId)
  const agentOptions = harnesses.map(harness => ({ value: harness.id, label: harness.name, icon: <HarnessLogo harnessId={harness.id} size={15} /> }))
  const modelOptions = offered.map(model => ({ value: model.id, label: modelLabel(model.id), icon: <ModelLogo modelId={model.id} /> }))
  if (harnessId && !validHarness) agentOptions.unshift({ value: harnessId, label: `${harnessId} (unavailable)`, icon: <HarnessLogo harnessId={harnessId} size={15} /> })
  if (modelId && !validModel) modelOptions.unshift({ value: modelId, label: `${modelLabel(modelId)} (unavailable)`, icon: <ModelLogo modelId={modelId} /> })
  const overwrites = !name && Object.hasOwn(profiles, nameInput)

  function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!profileNamePattern.test(nameInput)) {
      setValidation("Use 1–24 lowercase letters, numbers, hyphens or underscores, starting with a letter or number.")
      return
    }
    if (!validHarness || !validModel) {
      setValidation("Choose an available harness and model.")
      return
    }
    setValidation("")
    void onSave(nameInput, { harnessId, modelId })
  }

  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }}
    title={name ? `Edit preset ${name}` : "New preset"}
    footer={<>
      <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="submit" form={formId} disabled={busy}>{overwrites ? "Overwrite preset" : "Save preset"}</Button>
    </>}>
    <form id={formId} className="settings-card-body" onSubmit={submit}>
      <Field label="Name" hint="Lowercase letters, numbers, hyphens or underscores.">
        <input value={nameInput} disabled={busy || Boolean(name)} maxLength={24}
          onChange={event => { setNameInput(event.target.value); setValidation("") }} />
      </Field>
      {overwrites && <p className="management-muted">This name already exists. Saving replaces its harness and model.</p>}
      <Field label="Harness"><SearchSelect label="Harness" options={agentOptions} value={harnessId} disabled={busy}
        onChange={id => { setHarnessId(id); setModelId(modelAfterHarnessChange(models, id, modelId)); setValidation("") }} /></Field>
      <Field label="Model"><SearchSelect label="Model" options={modelOptions} value={modelId} disabled={busy}
        onChange={id => { setModelId(id); setValidation("") }} /></Field>
      {(validation || error || modelsError) && <ErrorNotice>{validation || error || modelsError}</ErrorNotice>}
    </form>
  </ManagementDialog>
}
