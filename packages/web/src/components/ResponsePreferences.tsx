import React from "react"
import type { TeamSummary } from "@moyai/shared"
import { api } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { ErrorNotice, PanelHeader, SaveButton, SettingRow, SettingsGroup, Select, errorMessage, useLoad } from "./ManagementUI"

const MAX_LENGTH = 4000

function InstructionsForm({ title, description, label, placeholder, current, picker, scope, onSave }: {
  title: string
  description: string
  label: string
  placeholder: string
  current: string
  /** A row above the text that chooses whose instructions these are. */
  picker?: React.ReactNode
  /** Whose instructions these are. A new scope starts from what is saved for it. */
  scope?: string
  onSave: (text: string | null) => Promise<void>
}) {
  const [draft, setDraft] = React.useState<string>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const text = draft ?? current
  React.useEffect(() => { setDraft(undefined); setSaved(false); setError("") }, [scope])

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true); setError(""); setSaved(false)
    try {
      await onSave(text.trim() || null)
      setDraft(undefined)
      setSaved(true)
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <form className="settings-section" onSubmit={save}>
    <PanelHeader as="h2" title={title} description={description} />
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <SettingsGroup footer={<>
      <span role="status" className="management-muted">{saved ? "Saved." : ""}</span>
      <SaveButton dirty={text.trim() !== current} busy={busy} disabled={text.trim() === current} />
    </>}>
      {picker}
      <SettingRow stacked label={label}>
        {ids => <textarea {...ids} className="management-input" rows={5} maxLength={MAX_LENGTH} value={text} disabled={busy} placeholder={placeholder}
          onChange={event => { setDraft(event.target.value); setSaved(false) }} />}
      </SettingRow>
    </SettingsGroup>
  </form>
}

export function PersonalResponsePreferences({ account, onAccountChange }: { account: GatewayAccount; onAccountChange: AccountUpdate }) {
  return <InstructionsForm title="Your preferences" label="Preferences"
    description="Moyai follows these on every turn you send, in the web app and in Slack, including threads someone else started."
    placeholder="Keep replies to me under 25 words and lead with the verdict."
    current={account.responsePreference ?? ""}
    onSave={async text => onAccountChange(await api.saveResponsePreference(account.directoryId ?? account.subject ?? account.id, text))} />
}

export function OrganizationInstructions() {
  const { data, setData, error } = useLoad(api.organizationInstructions)
  return <>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {data && <InstructionsForm title="Organization instructions" label="Instructions"
      description="Moyai follows these on every turn for everyone in the organization. A person's own preferences win on reply style."
      placeholder="Link the Linear ticket in every pull request description."
      current={data.text ?? ""}
      onSave={async text => setData(await api.saveOrganizationInstructions(text))} />}
  </>
}

export function TeamInstructions({ teams, onSaved }: { teams: TeamSummary[]; onSaved: (team: Pick<TeamSummary, "id" | "instructions">) => void }) {
  const [selected, setSelected] = React.useState("")
  const team = teams.find(({ id }) => id === selected) ?? teams[0]
  if (!team) return null
  return <InstructionsForm scope={team.id} title="Team instructions" label="Instructions"
      picker={<SettingRow label="Team">
        <Select aria-label="Team" value={team.id} onChange={event => setSelected(event.target.value)}>
          {teams.map(({ id, alias }) => <option key={id} value={id}>{alias ? `${alias} (${id})` : id}</option>)}
        </Select>
      </SettingRow>}
      description="Moyai follows these on every turn a member of this team sends. They win over the organization's instructions, and a person's own preferences win on reply style."
      placeholder="Tag the platform on-call in every incident summary."
      current={team.instructions ?? ""}
      onSave={async text => onSaved((await api.saveTeamInstructions(team.id, text)).team)} />
}
