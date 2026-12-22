import React from "react"
import type {
  BlueprintOverrideInput,
  BlueprintSettingsView,
  RuntimeSettingsInput,
  RuntimeSettingsView,
  WarmPoolOverflow,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, PanelHeader, errorMessage, useLoad } from "./ManagementUI"

const BYTES_PER_MIB = 1024 * 1024

interface BlueprintDraft {
  cpu: string
  cpuRequest: string
  memory: string
  idleTimeoutSeconds: string
  prepareCommandsText: string
}

function blueprintDraftFrom(bp: BlueprintSettingsView): BlueprintDraft {
  return {
    cpu: bp.effective.cpu,
    cpuRequest: bp.effective.cpuRequest ?? "",
    memory: bp.effective.memory,
    idleTimeoutSeconds: String(bp.effective.idleTimeoutSeconds),
    prepareCommandsText: bp.effective.prepareCommands.join("\n"),
  }
}

export function RuntimeSettings() {
  const { data: settings, setData, error } = useLoad<RuntimeSettingsView>(["runtime-settings"], api.runtimeSettings, { keep: false })
  const [saved, setSaved] = React.useState("")
  return <section className="settings-section">
    <PanelHeader title="Runtime"
      description="Configure sandbox lifecycle, warm pool sizing, checkpoint limits, and blueprint resources. Saved values apply live without restarting pods.">
      {settings?.updatedAt && <span className="management-status active">Customized</span>}
    </PanelHeader>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!settings && !error && <p className="loading-hint" role="status">Loading runtime settings…</p>}
    {settings && <RuntimeSettingsForm
      key={settings.updatedAt ?? "defaults"}
      settings={settings}
      saved={saved}
      onEdit={() => setSaved("")}
      onChange={(next, message) => { setData(next); setSaved(message) }}
    />}
  </section>
}

function RuntimeSettingsForm({ settings, saved, onEdit, onChange }: {
  settings: RuntimeSettingsView
  saved: string
  onEdit: () => void
  onChange: (next: RuntimeSettingsView, message: string) => void
}) {
  const initialCheckpointMiB = String(Math.max(1, Math.round(settings.checkpointMaxBytes / BYTES_PER_MIB)))
  const initialBlueprints = React.useMemo(
    () => Object.fromEntries(settings.blueprints.map(bp => [bp.id, blueprintDraftFrom(bp)])),
    [settings],
  )
  const [sandboxIdleTimeoutSeconds, setSandboxIdleTimeoutSeconds] = React.useState(String(settings.sandboxIdleTimeoutSeconds))
  const [releaseTaskSandboxesAfterTurn, setReleaseTaskSandboxesAfterTurn] = React.useState(settings.releaseTaskSandboxesAfterTurn)
  const [warmPoolMin, setWarmPoolMin] = React.useState(String(settings.openSandboxWarmPoolMin))
  const [warmPoolMax, setWarmPoolMax] = React.useState(String(settings.openSandboxWarmPoolMax))
  const [warmPoolMaxConcurrentCreates, setWarmPoolMaxConcurrentCreates] = React.useState(String(settings.openSandboxWarmPoolMaxConcurrentCreates))
  const [warmPoolOverflow, setWarmPoolOverflow] = React.useState<WarmPoolOverflow>(settings.openSandboxWarmPoolOverflow)
  const [readyTimeoutSeconds, setReadyTimeoutSeconds] = React.useState(String(settings.openSandboxReadyTimeoutSeconds))
  const [checkpointMaxMiB, setCheckpointMaxMiB] = React.useState(initialCheckpointMiB)
  const [blueprints, setBlueprints] = React.useState<Record<string, BlueprintDraft>>(initialBlueprints)
  const [busy, setBusy] = React.useState(false)
  const [formError, setFormError] = React.useState("")

  function updateBlueprint(id: string, patch: Partial<BlueprintDraft>) {
    onEdit()
    setBlueprints(prev => ({ ...prev, [id]: { ...prev[id]!, ...patch } }))
  }

  function parseInteger(label: string, raw: string, min: number, max?: number): number {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) throw new Error(`${label} must be a whole number.`)
    const value = Number(trimmed)
    if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
      throw new Error(max !== undefined ? `${label} must be between ${min} and ${max}.` : `${label} must be at least ${min}.`)
    }
    return value
  }

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setFormError("")
    setBusy(true)
    try {
      const blueprintPayload: Record<string, BlueprintOverrideInput> = {}
      for (const bp of settings.blueprints) {
        const draft = blueprints[bp.id]
        const initial = initialBlueprints[bp.id]
        if (!draft || !initial) continue
        const patch: BlueprintOverrideInput = {}
        if (draft.cpu.trim() !== initial.cpu.trim()) {
          patch.cpu = draft.cpu.trim() || null
          if (draft.cpuRequest.trim() === initial.cpuRequest.trim() && draft.cpuRequest.trim()) {
            patch.cpuRequest = draft.cpuRequest.trim()
          }
        }
        if (draft.cpuRequest.trim() !== initial.cpuRequest.trim()) patch.cpuRequest = draft.cpuRequest.trim() || null
        if (draft.memory.trim() !== initial.memory.trim()) patch.memory = draft.memory.trim() || null
        if (draft.idleTimeoutSeconds.trim() !== initial.idleTimeoutSeconds.trim()) {
          patch.idleTimeoutSeconds = draft.idleTimeoutSeconds.trim() === ""
            ? null
            : parseInteger(`${bp.name} idle timeout`, draft.idleTimeoutSeconds, 0)
        }
        if (draft.prepareCommandsText !== initial.prepareCommandsText) {
          patch.prepareCommands = draft.prepareCommandsText
            .split("\n")
            .map(line => line.trim())
            .filter(Boolean)
        }
        if (Object.keys(patch).length) blueprintPayload[bp.id] = patch
      }
      const input: RuntimeSettingsInput = {}
      if (sandboxIdleTimeoutSeconds.trim() !== String(settings.sandboxIdleTimeoutSeconds)) {
        input.sandboxIdleTimeoutSeconds = parseInteger("Sandbox idle timeout", sandboxIdleTimeoutSeconds, 1)
      }
      if (releaseTaskSandboxesAfterTurn !== settings.releaseTaskSandboxesAfterTurn) {
        input.releaseTaskSandboxesAfterTurn = releaseTaskSandboxesAfterTurn
      }
      if (warmPoolMin.trim() !== String(settings.openSandboxWarmPoolMin)) {
        input.openSandboxWarmPoolMin = parseInteger("Warm pool min", warmPoolMin, 0)
      }
      if (warmPoolMax.trim() !== String(settings.openSandboxWarmPoolMax)) {
        input.openSandboxWarmPoolMax = parseInteger("Warm pool max", warmPoolMax, 0)
      }
      if (warmPoolMaxConcurrentCreates.trim() !== String(settings.openSandboxWarmPoolMaxConcurrentCreates)) {
        input.openSandboxWarmPoolMaxConcurrentCreates = parseInteger("Max concurrent creates", warmPoolMaxConcurrentCreates, 1)
      }
      if (warmPoolOverflow !== settings.openSandboxWarmPoolOverflow) {
        input.openSandboxWarmPoolOverflow = warmPoolOverflow
      }
      if (readyTimeoutSeconds.trim() !== String(settings.openSandboxReadyTimeoutSeconds)) {
        input.openSandboxReadyTimeoutSeconds = parseInteger("Sandbox ready timeout", readyTimeoutSeconds, 1)
      }
      if (checkpointMaxMiB.trim() !== initialCheckpointMiB) {
        input.checkpointMaxBytes = parseInteger("Checkpoint size limit (MiB)", checkpointMaxMiB, 1, 1024) * BYTES_PER_MIB
      }
      if (Object.keys(blueprintPayload).length) {
        input.blueprints = blueprintPayload
      }
      const next = await api.saveRuntimeSettings(input)
      onChange(next, "Runtime settings saved.")
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function reset() {
    setFormError("")
    setBusy(true)
    try {
      const next = await api.resetRuntimeSettings()
      onChange(next, "Runtime settings reset to defaults.")
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <form className="management-form" onSubmit={save}>
    {formError && <ErrorNotice>{formError}</ErrorNotice>}
    <div className="settings-card">
      <div className="settings-card-body">
        <h3 className="settings-card-title">Sandboxes &amp; Checkpoints</h3>
        <div className="settings-grid-2">
          <Field label="Sandbox idle timeout (seconds)">
            <input className="management-input" type="number" min={1} value={sandboxIdleTimeoutSeconds}
              onChange={e => { onEdit(); setSandboxIdleTimeoutSeconds(e.target.value) }} />
          </Field>
          <Field label="Sandbox ready timeout (seconds)">
            <input className="management-input" type="number" min={1} value={readyTimeoutSeconds}
              onChange={e => { onEdit(); setReadyTimeoutSeconds(e.target.value) }} />
          </Field>
          <Field label="Checkpoint max size (MiB, max 1024)">
            <input className="management-input" type="number" min={1} max={1024} value={checkpointMaxMiB}
              onChange={e => { onEdit(); setCheckpointMaxMiB(e.target.value) }} />
          </Field>
        </div>
        <label className="management-check">
          <input type="checkbox" checked={releaseTaskSandboxesAfterTurn}
            onChange={e => { onEdit(); setReleaseTaskSandboxesAfterTurn(e.target.checked) }} />
          Release task sandboxes immediately after each turn
        </label>
      </div>
    </div>

    <div className="settings-card">
      <div className="settings-card-body">
        <h3 className="settings-card-title">Warm pool</h3>
        <div className="settings-grid-2">
          <Field label="Warm pool min">
            <input className="management-input" type="number" min={0} value={warmPoolMin}
              onChange={e => { onEdit(); setWarmPoolMin(e.target.value) }} />
          </Field>
          <Field label="Warm pool max">
            <input className="management-input" type="number" min={0} value={warmPoolMax}
              onChange={e => { onEdit(); setWarmPoolMax(e.target.value) }} />
          </Field>
          <Field label="Max concurrent creates">
            <input className="management-input" type="number" min={1} value={warmPoolMaxConcurrentCreates}
              onChange={e => { onEdit(); setWarmPoolMaxConcurrentCreates(e.target.value) }} />
          </Field>
          <Field label="Overflow policy">
            <select className="management-input" value={warmPoolOverflow}
              onChange={e => { onEdit(); setWarmPoolOverflow(e.target.value as WarmPoolOverflow) }}>
              <option value="queue">Queue turns when pool is empty</option>
              <option value="create">Create cold sandbox on demand</option>
            </select>
          </Field>
        </div>
      </div>
    </div>

    <div className="settings-card">
      <div className="settings-card-body">
        <h3 className="settings-card-title">Blueprints</h3>
        {settings.blueprints.map(bp => {
          const draft = blueprints[bp.id] ?? blueprintDraftFrom(bp)
          return <div key={bp.id} className="settings-subsection">
            <h4>{bp.name} <span className="management-muted">({bp.id})</span></h4>
            <div className="settings-grid-2">
              <Field label="CPU limit (e.g. 2 or 1500m)">
                <input className="management-input" value={draft.cpu}
                  onChange={e => updateBlueprint(bp.id, { cpu: e.target.value })} />
              </Field>
              <Field label="CPU request (optional, e.g. 500m)">
                <input className="management-input" value={draft.cpuRequest} placeholder="Default (leave blank to inherit)"
                  onChange={e => updateBlueprint(bp.id, { cpuRequest: e.target.value })} />
              </Field>
              <Field label="Memory limit (e.g. 4Gi)">
                <input className="management-input" value={draft.memory}
                  onChange={e => updateBlueprint(bp.id, { memory: e.target.value })} />
              </Field>
              <Field label="Idle timeout (seconds, 0 = release after turn)">
                <input className="management-input" type="number" min={0} value={draft.idleTimeoutSeconds}
                  onChange={e => updateBlueprint(bp.id, { idleTimeoutSeconds: e.target.value })} />
              </Field>
            </div>
            <Field label="Prepare commands (one shell command per line)">
              <textarea className="management-input" rows={3} value={draft.prepareCommandsText}
                placeholder="npm ci"
                onChange={e => updateBlueprint(bp.id, { prepareCommandsText: e.target.value })} />
            </Field>
          </div>
        })}
      </div>
    </div>

    <div className="management-actions">
      <Button type="submit" disabled={busy}>Save runtime settings</Button>
      {settings.updatedAt && (
        <Button type="button" variant="outline" disabled={busy} onClick={() => void reset()}>
          Reset to defaults
        </Button>
      )}
      <span role="status" className="management-muted">{saved}</span>
    </div>
  </form>
}
