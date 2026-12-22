import React from "react"
import type { HarnessEntry, SessionPreference, SessionProfiles } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { ErrorNotice, Field, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

function preferenceValue(choice: SessionPreference | null | undefined) {
  return choice ? choice.kind + ":" + choice.id : ""
}

export function PersonalSessionDefaults({ account, onAccountChange, harnesses, models, profiles }: {
  account: GatewayAccount
  onAccountChange: AccountUpdate
  harnesses: HarnessEntry[]
  models: ModelItem[]
  profiles?: SessionProfiles
}) {
  const current = account.sessionPreference ?? null
  const [draft, setDraft] = React.useState<SessionPreference | null>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const entries: { choice: SessionPreference | null; label: string }[] = [
    { choice: null, label: "No personal default" },
    ...harnesses.map(({ id, name }) => ({ choice: { kind: "harness" as const, id }, label: "Harness: " + name })),
    ...models.map(({ id }) => ({ choice: { kind: "model" as const, id }, label: "Model: " + id })),
    ...Object.keys(profiles ?? {}).sort().map(id => ({ choice: { kind: "profile" as const, id }, label: "Profile: " + id })),
  ]
  if (current && !entries.some(entry => preferenceValue(entry.choice) === preferenceValue(current))) {
    entries.push({ choice: current, label: current.id + " (unavailable)" })
  }
  const selected = draft === undefined ? current : draft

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
        <p className="management-muted">Choose a harness, model, or saved profile for new web and Slack sessions.</p>
        {error && <ErrorNotice>{error}</ErrorNotice>}
        <Field label="Personal default">
          <SearchSelect label="Personal default" value={preferenceValue(selected)} disabled={busy}
            options={entries.map(({ choice, label }) => ({ value: preferenceValue(choice), label }))}
            onChange={value => {
              setDraft(entries.find(entry => preferenceValue(entry.choice) === value)?.choice ?? null)
              setSaved(false)
            }} />
        </Field>
      </div>
      <footer className="settings-card-footer">
        <span role="status" className="management-muted">{saved ? "Default saved." : ""}</span>
        <Button type="submit" disabled={busy || preferenceValue(selected) === preferenceValue(current)}>
          {busy ? "Saving…" : "Save default"}
        </Button>
      </footer>
    </form>
  </section>
}
