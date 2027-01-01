import React from "react"
import type { TeamSummary, UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type HarnessRoleScope, type HarnessSettingsView } from "../v2-api"
import { saveAndRefreshCatalog } from "../catalogRefresh"
import { ErrorNotice, Field, PanelHeader, Select, errorMessage, useLoad } from "./ManagementUI"
import { HarnessLogo } from "./HarnessLogo"
import "./harness-settings.css"
import {
  approvalModeSummary,
  configurableHarnesses,
  effectiveGlobalState,
  effectiveRoleState,
  globalAvailabilitySummary,
  hasCustomSettings,
  piApprovalNote,
  roleRestrictionSummary,
  validateHarnessConfigJson,
  type HarnessRow,
} from "../harnessSettingsState"

const ROLE_LABEL: Record<UserRole, string> = { admin: "Admin", member: "Member" }
const ROLES = (["member", "admin"] as const).map(value => ({ value, label: ROLE_LABEL[value] }))

export function HarnessSettings({ directory, defaults, onChanged }: {
  directory: boolean
  defaults: React.ReactNode
  onChanged: () => Promise<void>
}) {
  return <section className="settings-section">
    <PanelHeader title="Coding harnesses"
      description="Choose what new sessions start with, which harnesses people can use, and how tool approvals behave." />
    {defaults}
    {directory && <HarnessDirectoryControls onChanged={onChanged} />}
  </section>
}

function HarnessDirectoryControls({ onChanged }: { onChanged: () => Promise<void> }) {
  const [globalData, setGlobalData] = React.useState<HarnessSettingsView>()
  const [globalError, setGlobalError] = React.useState("")
  const [globalBusy, setGlobalBusy] = React.useState(false)
  const loadSeq = React.useRef(0)

  React.useEffect(() => {
    const seq = ++loadSeq.current
    void api.harnessSettings().then(
      next => {
        if (seq !== loadSeq.current) return
        setGlobalData(next)
        setGlobalError("")
      },
      err => {
        if (seq !== loadSeq.current) return
        setGlobalError(errorMessage(err))
      },
    )
    return () => { loadSeq.current += 1 }
  }, [])

  const applyGlobalView = React.useCallback((next: HarnessSettingsView) => {
    loadSeq.current += 1
    setGlobalData(next)
    setGlobalError("")
  }, [])

  const globalDisabledKey = React.useMemo(
    () => globalData ? [...globalData.disabledHarnessIds].sort().join("\0") : null,
    [globalData],
  )
  const piRow = globalData?.harnesses.find(harness => harness.id === "pi")
  const piGloballyEnabled = piRow ? !piRow.disabled : false

  return <>
    <GlobalHarnessAvailability
      data={globalData}
      error={globalError}
      busy={globalBusy}
      setBusy={setGlobalBusy}
      onSaved={applyGlobalView}
      onChanged={onChanged}
    />
    <TeamRoleHarnessRestrictions
      globalDisabledKey={globalDisabledKey}
      onChanged={onChanged}
    />
    <ToolApprovalMode
      piGloballyEnabled={piGloballyEnabled}
      onChanged={onChanged}
    />
    <AdvancedHarnessConfig
      data={globalData}
      error={globalError}
      busy={globalBusy}
      setBusy={setGlobalBusy}
      onConfigSaved={applyGlobalView}
    />
  </>
}

function GlobalHarnessAvailability({ data, error, busy, setBusy, onSaved, onChanged }: {
  data?: HarnessSettingsView
  error: string
  busy: boolean
  setBusy: React.Dispatch<React.SetStateAction<boolean>>
  onSaved: (next: HarnessSettingsView) => void
  onChanged: () => Promise<void>
}) {
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const rows = data?.harnesses ?? []
  const enabledCount = rows.filter(harness => !harness.disabled).length

  async function toggle(id: string, disabled: boolean) {
    if (!data || busy) return
    const next = disabled ? [...data.disabledHarnessIds, id] : data.disabledHarnessIds.filter(value => value !== id)
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      await saveAndRefreshCatalog(
        () => api.saveHarnessSettings(next),
        onSaved,
        onChanged,
      )
      setSaved(true)
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <div className="settings-section-group">
    <h3 className="settings-subheading">Global harness availability</h3>
    <p className="management-muted">Enable or disable harnesses across the entire organization. Harnesses disabled here stay disabled for every team and role. At least one harness must stay available.</p>
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading harnesses…</p>}
    {data && <>
      <p className="harness-effective-summary">{globalAvailabilitySummary(rows)}</p>
      <div className="settings-card">
        <table className="settings-table">
          <thead><tr><th>Harness</th><th>Availability</th><th>Effective state</th></tr></thead>
          <tbody>{rows.map(harness => {
            const lastEnabled = !harness.disabled && enabledCount === 1
            const state = effectiveGlobalState(harness)
            return <tr key={harness.id} className={harness.disabled ? "settings-disabled" : undefined}>
              <td><div className="settings-person"><HarnessLogo harnessId={harness.id} label={`${harness.name} logo`} size={18} />
                <span><strong>{harness.name}</strong><small>{harness.description}</small></span></div></td>
              <td>
                <label className="management-check" title={lastEnabled ? "At least one harness must stay available." : undefined}>
                  <input type="checkbox" checked={!harness.disabled} disabled={busy || lastEnabled}
                    aria-label={`Allow ${harness.name} globally`} onChange={event => void toggle(harness.id, !event.target.checked)} />
                  {harness.disabled ? "Disabled" : "Enabled"}
                </label>
              </td>
              <td><span className={state.tone === "available" ? "settings-allowed" : "settings-muted-cell"}>{state.label}</span></td>
            </tr>
          })}</tbody>
        </table>
      </div>
    </>}
    <span role="status" className="management-muted">{saved ? "Global harness availability saved. New turns pick up changes; existing sessions on a disabled harness can no longer run turns." : ""}</span>
  </div>
}

function TeamRoleHarnessRestrictions({ globalDisabledKey, onChanged }: {
  globalDisabledKey: string | null
  onChanged: () => Promise<void>
}) {
  const { data: teamsData, error: teamsError } = useLoad(api.listTeams)
  const teams = teamsData?.teams ?? []
  const [selectedTeamId, setSelectedTeamId] = React.useState("")
  const [role, setRole] = React.useState<UserRole>("member")

  const effectiveTeam: TeamSummary | undefined = React.useMemo(() => {
    if (!teams.length) return undefined
    return teams.find(team => team.id === selectedTeamId) ?? teams[0]
  }, [teams, selectedTeamId])

  const scope = React.useMemo<HarnessRoleScope | undefined>(
    () => effectiveTeam ? { teamId: effectiveTeam.id, role } : undefined,
    [effectiveTeam, role],
  )

  return <div className="settings-section-group">
    <h3 className="settings-subheading">Team & role restrictions</h3>
    <p className="management-muted">Restrict specific harnesses for an existing role on a team. Global disables are always inherited and cannot be overridden here.</p>
    {teamsError && <ErrorNotice>{teamsError}</ErrorNotice>}
    {teamsData && !teams.length && <p className="management-muted">No teams yet. Team and role restrictions become available once users belong to a team.</p>}
    {effectiveTeam && scope && <>
      <div className="settings-form-grid">
        <Field label="Team">
          <Select aria-label="Team" value={effectiveTeam.id} onChange={event => setSelectedTeamId(event.target.value)}>
            {teams.map(team => <option key={team.id} value={team.id}>{team.alias ?? team.id}</option>)}
          </Select>
        </Field>
        <Field label="Role">
          <Select aria-label="Role" value={role} onChange={event => setRole(event.target.value as UserRole)}>
            {ROLES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </Select>
        </Field>
      </div>
      <ScopedHarnessTable
        key={`${scope.teamId}:${scope.role}`}
        scope={scope}
        teamName={effectiveTeam.alias ?? effectiveTeam.id}
        roleLabel={ROLE_LABEL[scope.role]}
        globalDisabledKey={globalDisabledKey}
        onChanged={onChanged}
      />
    </>}
  </div>
}

function ScopedHarnessTable({ scope, teamName, roleLabel, globalDisabledKey, onChanged }: {
  scope: HarnessRoleScope
  teamName: string
  roleLabel: string
  globalDisabledKey: string | null
  onChanged: () => Promise<void>
}) {
  const [data, setData] = React.useState<HarnessSettingsView>()
  const [error, setError] = React.useState("")
  const [refreshing, setRefreshing] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const requestSeq = React.useRef(0)
  const refreshingRef = React.useRef(false)
  const savingRef = React.useRef(false)
  const pendingRefreshRef = React.useRef(false)
  const lastDisabledKey = React.useRef(globalDisabledKey)

  const loadScope = React.useCallback(async () => {
    const seq = ++requestSeq.current
    refreshingRef.current = true
    setRefreshing(true)
    try {
      const next = await api.harnessSettings(scope)
      if (seq !== requestSeq.current) return
      setData(next)
      setError("")
    } catch (err) {
      if (seq !== requestSeq.current) return
      setError(errorMessage(err))
    } finally {
      if (seq === requestSeq.current) {
        refreshingRef.current = false
        setRefreshing(false)
      }
    }
  }, [scope])

  React.useEffect(() => {
    void loadScope()
    return () => { requestSeq.current += 1 }
  }, [loadScope])

  React.useEffect(() => {
    if (globalDisabledKey === null) return
    if (lastDisabledKey.current === null) {
      lastDisabledKey.current = globalDisabledKey
      return
    }
    if (globalDisabledKey !== lastDisabledKey.current) {
      lastDisabledKey.current = globalDisabledKey
      if (savingRef.current) {
        pendingRefreshRef.current = true
      } else {
        void loadScope()
      }
    }
  }, [globalDisabledKey, loadScope])

  const rows = data?.harnesses ?? []
  const enabledCount = rows.filter(harness => !harness.disabled).length
  const roleRestrictedCount = data?.disabledHarnessIds.length ?? 0

  async function saveDisabledIds(next: string[]) {
    const cancelledRefresh = refreshingRef.current
    const seq = ++requestSeq.current
    refreshingRef.current = false
    savingRef.current = true
    setRefreshing(false)
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      await saveAndRefreshCatalog(
        () => api.saveHarnessSettings(next, scope),
        view => {
          if (seq === requestSeq.current) setData(view)
        },
        onChanged,
      )
      if (seq === requestSeq.current) setSaved(true)
    } catch (err) {
      if (cancelledRefresh) pendingRefreshRef.current = true
      if (seq === requestSeq.current) setSaveError(errorMessage(err))
    } finally {
      savingRef.current = false
      setBusy(false)
      if (pendingRefreshRef.current) {
        pendingRefreshRef.current = false
        void loadScope()
      }
    }
  }

  async function toggle(id: string, restricted: boolean) {
    if (!data) return
    const next = restricted ? [...data.disabledHarnessIds, id] : data.disabledHarnessIds.filter(value => value !== id)
    await saveDisabledIds(next)
  }

  const controlsDisabled = busy || refreshing

  return <>
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading team restrictions…</p>}
    {data && <>
      <div className="harness-summary-bar">
        <p className="harness-effective-summary">{roleRestrictionSummary(rows, teamName, roleLabel)}</p>
        {roleRestrictedCount > 0 && <Button type="button" variant="outline" size="sm" disabled={controlsDisabled}
          onClick={() => void saveDisabledIds([])}>Reset role restrictions</Button>}
      </div>
      <div className="settings-card">
        <table className="settings-table">
          <thead><tr><th>Harness</th><th>Role access</th><th>Effective state</th></tr></thead>
          <tbody>{rows.map(harness => {
            const lastEnabled = !harness.disabled && enabledCount === 1
            const state = effectiveRoleState(harness, roleLabel)
            return <tr key={harness.id} className={harness.disabled ? "settings-disabled" : undefined}>
              <td><div className="settings-person"><HarnessLogo harnessId={harness.id} label={`${harness.name} logo`} size={18} />
                <span><strong>{harness.name}</strong></span></div></td>
              <td>
                <label className="management-check" title={harness.inherited ? "Disabled globally above." : lastEnabled ? "At least one harness must stay available for this team and role." : undefined}>
                  <input type="checkbox" checked={!harness.disabled} disabled={controlsDisabled || lastEnabled || harness.inherited}
                    aria-label={`Allow ${harness.name} for ${teamName} ${roleLabel}`}
                    onChange={event => void toggle(harness.id, !event.target.checked)} />
                  {harness.inherited ? "Inherited" : harness.disabled ? "Restricted" : "Allowed"}
                </label>
              </td>
              <td><span className={state.tone === "available" ? "settings-allowed" : state.tone === "restricted" ? "settings-tag-danger" : "settings-muted-cell"}>{state.label}</span></td>
            </tr>
          })}</tbody>
        </table>
      </div>
    </>}
    <span role="status" className="management-muted">{saved ? `Restrictions saved for ${teamName} · ${roleLabel}.` : ""}</span>
  </>
}

function ToolApprovalMode({ piGloballyEnabled, onChanged }: {
  piGloballyEnabled: boolean
  onChanged: () => Promise<void>
}) {
  const { data, setData, error } = useLoad(api.harnessPermissions)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)

  async function selectMode(allowYolo: boolean) {
    if (data?.allowYolo === allowYolo) return
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      setData(await api.saveHarnessPermissions(allowYolo))
      await onChanged()
      setSaved(true)
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <div className="settings-section-group">
    <h3 className="settings-subheading">Tool approval mode</h3>
    <p className="management-muted">Choose whether coding harnesses run tools and commands automatically or ask the user to approve each request.</p>
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading tool approval mode…</p>}
    {data && <>
      <p className="harness-effective-summary">{approvalModeSummary(data.allowYolo)}</p>
      <div className="settings-card">
        <div className="harness-approval-options" role="radiogroup" aria-label="Tool approval mode">
          <label className="harness-approval-option">
            <input type="radio" name="tool-approval-mode" value="auto" checked={data.allowYolo} disabled={busy}
              onChange={() => void selectMode(true)} />
            <span>
              <strong>Auto-approve tool requests (default)</strong>
              <small>Harnesses run tools and commands automatically without pausing for approval (also known as YOLO mode).</small>
            </span>
          </label>
          <label className="harness-approval-option">
            <input type="radio" name="tool-approval-mode" value="ask" checked={!data.allowYolo} disabled={busy}
              onChange={() => void selectMode(false)} />
            <span>
              <strong>Ask before running tools</strong>
              <small>Sessions pause for user approval before tools or commands run, and hide the Always allow shortcut.</small>
            </span>
          </label>
        </div>
        <p className={!data.allowYolo && piGloballyEnabled ? "harness-note harness-note-warning" : "harness-note"}>
          {piApprovalNote(data.allowYolo, piGloballyEnabled)}
        </p>
      </div>
    </>}
    <span role="status" className="management-muted">{saved ? "Tool approval mode saved." : ""}</span>
  </div>
}

function AdvancedHarnessConfig({ data, error, busy, setBusy, onConfigSaved }: {
  data?: HarnessSettingsView
  error: string
  busy: boolean
  setBusy: React.Dispatch<React.SetStateAction<boolean>>
  onConfigSaved: (next: HarnessSettingsView) => void
}) {
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const [editing, setEditing] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState("")

  const allRows = data?.harnesses ?? []
  const { rows, customizedCount, nonConfigurableCount } = React.useMemo(() => configurableHarnesses(allRows), [allRows])
  const editingRow = rows.find(harness => harness.id === editing)
  const validation = React.useMemo(() => validateHarnessConfigJson(draft), [draft])

  function openEditor(harness: HarnessRow) {
    setSaveError(""); setSaved(false)
    setEditing(harness.id)
    setDraft(JSON.stringify(harness.settings ?? {}, null, 2))
  }

  async function saveSettings(settings: Record<string, unknown> | null, harnessId = editing) {
    if (!harnessId || busy) return
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      const next = await api.saveHarnessConfig(harnessId, settings)
      onConfigSaved(next)
      if (harnessId === editing) setEditing(null)
      setSaved(true)
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  function submitDraft() {
    if (!validation.settings) return
    void saveSettings(validation.keys.length ? validation.settings : null)
  }

  return <div className="settings-section-group">
    <details className="management-details">
      <summary>
        Advanced — Harness configuration files (JSON)
        {customizedCount > 0 ? ` · ${customizedCount} customized` : ""}
      </summary>
      <div className="settings-section-group">
        <p className="management-muted">Merge a JSON object into a harness's workspace config file in every sandbox before it starts (for example, <code>.claude/settings.json</code> for Claude Code). Nested objects merge on top of repository defaults; lists and values you set here win.</p>
        {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
        {data && <div className="settings-card">
          <table className="settings-table">
            <thead><tr><th>Harness</th><th>Workspace file</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>{rows.map(harness => {
              const configured = hasCustomSettings(harness)
              const keyCount = configured && harness.settings ? Object.keys(harness.settings).length : 0
              return <tr key={harness.id}>
                <td><div className="settings-person"><HarnessLogo harnessId={harness.id} label={`${harness.name} logo`} size={18} />
                  <span><strong>{harness.name}</strong></span></div></td>
                <td className="settings-mono-cell">{harness.settingsFile ?? "—"}</td>
                <td>{harness.settingsFile
                  ? configured
                    ? <span className="settings-allowed">Customized ({keyCount} {keyCount === 1 ? "key" : "keys"})</span>
                    : <span className="settings-muted-cell">Default</span>
                  : <span className="settings-muted-cell">No longer applied</span>}</td>
                <td>{harness.settingsFile
                  ? <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => openEditor(harness)}>
                      {configured ? "Edit JSON" : "Add JSON"}
                    </Button>
                  : <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => void saveSettings(null, harness.id)}>
                      Remove settings
                    </Button>}</td>
              </tr>
            })}</tbody>
          </table>
          {nonConfigurableCount > 0 && <p className="management-muted">Other harnesses do not apply custom workspace JSON files yet.</p>}
        </div>}
        {editingRow && <div className="settings-card">
          <PanelHeader title={`${editingRow.name} configuration JSON`}
            description={`Merged into ${editingRow.settingsFile} in every sandbox workspace before ${editingRow.name} starts.`} />
          <Field label={`Settings JSON — merged into ${editingRow.settingsFile}`}>
            <textarea className="harness-json-textarea" rows={10} value={draft} spellCheck={false}
              aria-label={`${editingRow.name} settings JSON`} disabled={busy}
              aria-invalid={Boolean(validation.error)}
              onChange={event => setDraft(event.target.value)} />
          </Field>
          <p role="status" className="management-muted">
            {validation.error !== undefined ? validation.error
              : validation.keys.length === 0 ? "Empty object — saving removes the customization."
              : `Valid JSON. Saving applies ${validation.keys.length === 1 ? "1 setting" : `${validation.keys.length} settings`} (${validation.keys.join(", ")}) to every new ${editingRow.name} turn.`}
          </p>
          <div className="management-actions">
            <Button type="button" disabled={busy || Boolean(validation.error)} onClick={submitDraft}>{busy ? "Saving…" : "Save settings"}</Button>
            <Button type="button" variant="outline" disabled={busy || Boolean(validation.error)}
              onClick={() => setDraft(JSON.stringify(validation.settings ?? {}, null, 2))}>Format</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => { setEditing(null); setSaveError("") }}>Cancel</Button>
            <Button type="button" variant="destructive" disabled={busy || !editingRow.settings} onClick={() => void saveSettings(null)}>Remove</Button>
          </div>
        </div>}
        <span role="status" className="management-muted">{saved ? "Harness configuration saved. New turns pick up changes." : ""}</span>
      </div>
    </details>
  </div>
}
