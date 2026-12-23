import React from "react"
import { resolveSessionPreference, type HarnessEntry, type SessionPreference, type SessionProfiles } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { selectDraftDefaults } from "../modelSelection"
import { EffortSelect } from "./EffortSelect"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { ErrorNotice, Field, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

function preferenceValue(choice: SessionPreference | null | undefined) {
  return choice ? choice.kind + ":" + choice.id : ""
}

function effortOf(choice: SessionPreference | null) {
  return choice && choice.kind !== "harness" ? choice.reasoningEffort : undefined
}

export function PersonalSessionDefaults({ account, onAccountChange, harnesses, defaults, defaultLoading, defaultError, models, modelLoadFailed, profiles, profileError }: {
  account: GatewayAccount
  onAccountChange: AccountUpdate
  harnesses: HarnessEntry[]
  defaults?: SessionDefaults
  defaultLoading: boolean
  defaultError?: boolean
  models: ModelItem[]
  modelLoadFailed?: boolean
  profiles?: SessionProfiles
  profileError?: string
}) {
  const current = account.sessionPreference ?? null
  const waitingForPreset = current?.kind === "profile" && !profiles
  const presetLoadFailed = waitingForPreset && Boolean(profileError)
  const [draft, setDraft] = React.useState<SessionPreference | null>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const entries: { choice: SessionPreference | null; label: string }[] = [
    { choice: null, label: "No personal default" },
    ...harnesses.map(({ id, name }) => ({ choice: { kind: "harness" as const, id }, label: "Harness: " + name })),
    ...models.map(({ id }) => ({ choice: { kind: "model" as const, id }, label: "Model: " + id })),
    ...Object.keys(profiles ?? {}).sort().map(id => ({ choice: { kind: "profile" as const, id }, label: "Preset: " + id })),
  ]
  if (current && !entries.some(entry => preferenceValue(entry.choice) === preferenceValue(current))) {
    entries.push({ choice: current, label: waitingForPreset ? "Preset: " + current.id : current.id + " (unavailable)" })
  }
  const staleDraft = draft != null && !entries.some(entry => preferenceValue(entry.choice) === preferenceValue(draft))
  if (staleDraft) setDraft(undefined)
  const selected = draft === undefined || staleDraft ? current : draft
  const resolve = (choice: SessionPreference | null) => defaults && resolveSessionPreference(choice, defaults,
    id => harnesses.some(harness => harness.id === id), models, profiles)
  const personal = resolve(current)
  const selectedModel = resolve(selected)?.modelId
  const resolved = personal ?? defaults
  const effective = resolved && selectDraftDefaults(models, resolved)
  const harnessName = harnesses.find(harness => harness.id === effective?.harnessId)?.name ?? effective?.harnessId
  const showEffectiveDefault = !defaultLoading && !defaultError && !modelLoadFailed && !presetLoadFailed && effective?.modelId

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true); setError(""); setSaved(false)
    try {
      onAccountChange(await api.saveSessionPreference(account.directoryId ?? account.subject ?? account.id, selected))
      setDraft(undefined)
      setSaved(true)
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <section className="settings-section">
    <form className="settings-card" onSubmit={save}>
      <div className="settings-card-body">
        <h2>New session default</h2>
        <p className="management-muted">Choose a harness, model, or saved preset for new web and Slack sessions. A model or preset can also set the reasoning effort they start at. Picks in the composer are one-off and don’t change this default.</p>
        <p role="status">
          {defaultError ? "Couldn’t verify the effective default because harnesses couldn’t be loaded."
            : modelLoadFailed ? "Couldn’t verify the effective default because models couldn’t be loaded."
            : presetLoadFailed ? "Couldn’t verify the effective default because presets couldn’t be loaded."
            : defaultLoading ? "Loading effective default…"
            : showEffectiveDefault
            ? <><strong>Effective default:</strong> {harnessName} · {showEffectiveDefault} — {personal ? "Your personal default" : "Workspace default"}</>
            : "No effective default is available."}
          {showEffectiveDefault && current && !personal && (
            <span className="management-muted"> (Your personal default is unavailable.)</span>
          )}
        </p>
        {error && <ErrorNotice>{error}</ErrorNotice>}
        <Field label="Personal default">
          <SearchSelect label="Personal default" value={preferenceValue(selected)} disabled={busy}
            options={entries.map(({ choice, label }) => ({ value: preferenceValue(choice), label }))}
            onChange={value => {
              // Picking the saved default again restores it as saved, effort included.
              setDraft(value === preferenceValue(current) ? undefined : entries.find(entry => preferenceValue(entry.choice) === value)?.choice ?? null)
              setSaved(false)
            }} />
        </Field>
        {selected && selected.kind !== "harness" && selectedModel && <EffortSelect modelId={selectedModel} value={selected.reasoningEffort ?? null} disabled={busy}
          onChange={effort => { setDraft({ ...selected, reasoningEffort: effort ?? undefined }); setSaved(false) }} />}
      </div>
      <footer className="settings-card-footer">
        <span role="status" className="management-muted">{saved ? "Default saved." : ""}</span>
        <Button type="submit" disabled={busy || (preferenceValue(selected) === preferenceValue(current) && effortOf(selected) === effortOf(current))}>
          {busy ? "Saving…" : "Save default"}
        </Button>
      </footer>
    </form>
  </section>
}
