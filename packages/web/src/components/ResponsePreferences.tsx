import React from "react"
import type { TeamSummary } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { ErrorNotice, Field, errorMessage, useLoad } from "./ManagementUI"

const MAX_LENGTH = 4000

function InstructionsForm({ title, description, label, placeholder, current, onSave }: {
  title: string
  description: string
  label: string
  placeholder: string
  current: string
  onSave: (text: string | null) => Promise<void>
}) {
  const [draft, setDraft] = React.useState<string>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const text = draft ?? current

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true); setError(""); setSaved(false)
    try {
      await onSave(text.trim() || null)
      setDraft(undefined)
      setSaved(true)
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <form className="settings-card" onSubmit={save}>
    <div className="settings-card-body">
      <h2>{title}</h2>
      <p className="management-muted">{description}</p>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Field label={label}>
        <textarea aria-label={label} rows={5} maxLength={MAX_LENGTH} value={text} disabled={busy} placeholder={placeholder}
          onChange={event => { setDraft(event.target.value); setSaved(false) }} />
      </Field>
    </div>
    <footer className="settings-card-footer">
      <span role="status" className="management-muted">{saved ? "Saved." : ""}</span>
      <Button type="submit" disabled={busy || text.trim() === current}>{busy ? "Saving…" : "Save"}</Button>
    </footer>
  </form>
}

export function PersonalResponsePreferences({ account, onAccountChange }: { account: GatewayAccount; onAccountChange: AccountUpdate }) {
  return <section className="settings-section">
    <InstructionsForm title="Your preferences" label="Preferences"
      description="Moyai follows these on every turn you send, in the web app and in Slack, including threads someone else started."
      placeholder="Keep replies to me under 25 words and lead with the verdict."
      current={account.responsePreference ?? ""}
      onSave={async text => onAccountChange(await api.saveResponsePreference(account.directoryId ?? account.subject ?? account.id, text))} />
  </section>
}

export function OrganizationInstructions() {
  const { data, setData, error } = useLoad(api.organizationInstructions)
  return <div className="settings-section-group">
    <h3 className="settings-subheading">Organization instructions</h3>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {data && <InstructionsForm title="Always-on instructions" label="Instructions"
      description="Moyai follows these on every turn for everyone in the organization. A person's own preferences win on reply style."
      placeholder="Link the Linear ticket in every pull request description."
      current={data.text ?? ""}
      onSave={async text => setData(await api.saveOrganizationInstructions(text))} />}
  </div>
}

export function TeamInstructions({ teams, onSaved }: { teams: TeamSummary[]; onSaved: (team: Pick<TeamSummary, "id" | "instructions">) => void }) {
  const [selected, setSelected] = React.useState("")
  const team = teams.find(({ id }) => id === selected) ?? teams[0]
  if (!team) return null
  return <div className="settings-section-group">
    <h3 className="settings-subheading">Team instructions</h3>
    <Field label="Team">
      <select className="management-input" aria-label="Team" value={team.id} onChange={event => setSelected(event.target.value)}>
        {teams.map(({ id, alias }) => <option key={id} value={id}>{alias ? `${alias} (${id})` : id}</option>)}
      </select>
    </Field>
    <InstructionsForm key={team.id} title="Always-on team instructions" label="Instructions"
      description="Moyai follows these on every turn a member of this team sends. They win over the organization's instructions, and a person's own preferences win on reply style."
      placeholder="Tag the platform on-call in every incident summary."
      current={team.instructions ?? ""}
      onSave={async text => onSaved((await api.saveTeamInstructions(team.id, text)).team)} />
  </div>
}
