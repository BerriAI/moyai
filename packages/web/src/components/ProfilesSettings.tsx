import React from "react"
import { Check, Ellipsis, Plus } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { profileNamePattern, type HarnessEntry, type SessionProfile, type SessionProfiles } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem } from "../v2-api"
import { HarnessLogo } from "./HarnessLogo"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

export function ProfilesSettings({ profiles, loadError, onChanged, onRetry, harnesses, models, modelsError, selected, pair, onUse }: {
  profiles?: SessionProfiles
  loadError: string
  onChanged: (profiles: SessionProfiles) => void
  onRetry: () => void
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsError: string
  // The preset saved as the personal default, if any.
  selected?: string
  // What new sessions use now, offered as the starting point for a new preset.
  pair?: SessionProfile
  onUse: (name: string) => void
}) {
  const [editing, setEditing] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<string | null>(null)
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const newPreset = React.useRef<HTMLButtonElement>(null)
  const returnTo = React.useRef<HTMLButtonElement | null>(null)
  const entries = Object.entries(profiles ?? {}).sort(([a], [b]) => a.localeCompare(b, "en"))
  const pairSaved = !pair || entries.some(([, { harnessId, modelId }]) => harnessId === pair.harnessId && modelId === pair.modelId)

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

  function returnFocus(event: Event) {
    event.preventDefault()
    const target = returnTo.current?.isConnected ? returnTo.current : newPreset.current
    target?.focus()
  }

  return <section className="settings-section-group">
    <header>
      <h2 className="settings-subheading">Presets</h2>
      <p className="management-muted">A saved harness and model. Click one to make it your default, or pick it in the composer or Slack.</p>
    </header>
    {loadError && <><ErrorNotice>{loadError}</ErrorNotice><Button variant="outline" onClick={onRetry}>Retry</Button></>}
    {!profiles && !loadError && <p role="status">Loading presets…</p>}
    {profiles && <div className="preset-list">
      {entries.map(([name, profile]) => <PresetChip key={name} name={name} profile={profile} harnesses={harnesses} models={models}
        selected={name === selected} busy={busy} onUse={() => onUse(name)}
        onEdit={trigger => { returnTo.current = trigger; setError(""); setEditing(name) }}
        onDelete={trigger => { returnTo.current = trigger; setError(""); setDeleting(name) }} />)}
      <Button ref={newPreset} variant="ghost" disabled={busy}
        onClick={event => { returnTo.current = event.currentTarget; setError(""); setEditing("") }}>
        <Plus size={14} /> {pairSaved ? "New preset" : "Save this pair as a preset"}
      </Button>
    </div>}
    {editing !== null && <ProfileEditor name={editing} profile={editing ? profiles?.[editing] : pair}
      profiles={profiles ?? {}} harnesses={harnesses} models={models} modelsError={modelsError} busy={busy} error={error}
      onReturnFocus={returnFocus} onClose={() => setEditing(null)} onSave={(name, profile) => change(() => api.saveProfile(name, profile))} />}
    {deleting !== null && <ManagementDialog open onOpenChange={open => { if (!open && !busy) setDeleting(null) }}
      title={`Delete preset ${deleting}?`} onCloseAutoFocus={returnFocus}
      description={deleting === selected
        ? "This removes the preset from the web and Slack. It’s your default, so new sessions will use the workspace default."
        : "This removes the preset from the web and Slack."}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setDeleting(null)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void change(() => api.deleteProfile(deleting))}>Delete preset</Button>
      </>}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
  </section>
}

function PresetChip({ name, profile, harnesses, models, selected, busy, onUse, onEdit, onDelete }: {
  name: string
  profile: SessionProfile
  harnesses: HarnessEntry[]
  models: ModelItem[]
  selected: boolean
  busy: boolean
  onUse: () => void
  onEdit: (trigger: HTMLButtonElement | null) => void
  onDelete: (trigger: HTMLButtonElement | null) => void
}) {
  const trigger = React.useRef<HTMLButtonElement>(null)
  const harness = harnesses.find(({ id }) => id === profile.harnessId)
  // An empty catalog is still loading or failed to load, which says nothing about this preset.
  const available = (!harnesses.length || harness) && (!models.length || models.some(({ id }) => id === profile.modelId))
  const summary = `${harness?.name ?? profile.harnessId} · ${profile.modelId}${available ? "" : " (unavailable)"}`
  return <div className="preset-chip" data-selected={selected || undefined}>
    <button type="button" className="preset-use" aria-pressed={selected} title={summary}
      disabled={!available} onClick={() => { if (!selected) onUse() }}>
      <HarnessLogo harnessId={profile.harnessId} size={15} />
      <span>{name}</span>
      {selected && <Check size={14} aria-hidden />}
    </button>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button ref={trigger} variant="ghost" size="icon-sm" aria-label={`Edit or delete ${name}`} disabled={busy}><Ellipsis size={15} /></Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu settings-menu" align="start" sideOffset={4}>
          <DropdownMenu.Item className="settings-menu-item" onSelect={() => onEdit(trigger.current)}>Edit</DropdownMenu.Item>
          <DropdownMenu.Item className="settings-menu-item settings-menu-danger" onSelect={() => onDelete(trigger.current)}>Delete</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  </div>
}

function ProfileEditor({ name, profile, profiles, harnesses, models, modelsError, busy, error, onReturnFocus, onClose, onSave }: {
  name: string
  profile?: SessionProfile
  profiles: SessionProfiles
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsError: string
  busy: boolean
  error: string
  onReturnFocus: (event: Event) => void
  onClose: () => void
  onSave: (name: string, profile: SessionProfile) => Promise<void>
}) {
  const formId = React.useId()
  const [nameInput, setNameInput] = React.useState(name)
  const [harnessId, setHarnessId] = React.useState(profile?.harnessId ?? "")
  const [modelId, setModelId] = React.useState(profile?.modelId ?? "")
  const [validation, setValidation] = React.useState("")
  const validHarness = harnesses.some(harness => harness.id === harnessId)
  const validModel = models.some(model => model.id === modelId)
  const agentOptions = harnesses.map(harness => ({ value: harness.id, label: harness.name, icon: <HarnessLogo harnessId={harness.id} size={15} /> }))
  const modelOptions = models.map(model => ({ value: model.id, label: model.id }))
  if (harnessId && !validHarness) agentOptions.unshift({ value: harnessId, label: `${harnessId} (unavailable)`, icon: <HarnessLogo harnessId={harnessId} size={15} /> })
  if (modelId && !validModel) modelOptions.unshift({ value: modelId, label: `${modelId} (unavailable)` })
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
    title={name ? `Edit preset ${name}` : "New preset"} onCloseAutoFocus={onReturnFocus}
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
        onChange={id => { setHarnessId(id); setValidation("") }} /></Field>
      <Field label="Model"><SearchSelect label="Model" options={modelOptions} value={modelId} disabled={busy}
        onChange={id => { setModelId(id); setValidation("") }} /></Field>
      {(validation || error || modelsError) && <ErrorNotice>{validation || error || modelsError}</ErrorNotice>}
    </form>
  </ManagementDialog>
}
