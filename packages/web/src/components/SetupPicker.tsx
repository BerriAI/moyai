import React from "react"
import { Check, ChevronDown, Plus, Route } from "lucide-react"
import { Popover } from "radix-ui"
import { modelAvailableForHarness, profileNamePattern, type HarnessEntry, type ReasoningEffort, type SessionProfile, type SessionProfiles } from "@moyai/shared"
import type { ModelItem } from "../v2-api"
import { matchingProfile, modelDisplay, modelsForHarness, suggestProfileName } from "../modelSelection"
import { effortLabel, useEffort } from "./EffortSelect"
import { HarnessLogo } from "./HarnessLogo"
import { errorMessage } from "./ManagementUI"
import { ModelLogo } from "./ModelLogo"
import { ChoiceBadge, SearchOptions } from "./SearchSelect"
import "./setup-picker.css"

interface SetupPickerProps {
  harnesses: HarnessEntry[]
  models: ModelItem[]
  profiles?: SessionProfiles
  // Break the tie, in order, when several profiles hold the same harness and model.
  preferredProfiles: (string | undefined)[]
  harnessId: string
  modelId: string
  effort: ReasoningEffort | null
  disabled: boolean
  busy: boolean
  profilesDisabled: boolean
  harnessDisabled: boolean
  modelDisabled: boolean
  // Why part of the panel is unavailable right now.
  note?: string
  onApplyProfile: (name: string) => Promise<void>
  onSaveProfile?: (name: string, profile: SessionProfile) => Promise<void>
  // Reports a failed save once its form is gone.
  onSaveFailed: (message: string) => void
  onChangeHarness: (id: string) => void
  onChangeModel: (id: string) => void
  onChangeEffort?: (effort: ReasoningEffort | null) => Promise<void>
}

/** One composer button that names what will run and opens profile, harness, model and effort together. */
export function SetupPicker({
  harnesses, models, profiles, preferredProfiles, harnessId, modelId, effort, disabled, busy,
  profilesDisabled, harnessDisabled, modelDisabled, note,
  onApplyProfile, onSaveProfile, onSaveFailed, onChangeHarness, onChangeModel, onChangeEffort,
}: SetupPickerProps) {
  const [open, setOpen] = React.useState(false)
  const levels = useEffort(modelId, effort, onChangeEffort)
  const harnessName = harnesses.find(harness => harness.id === harnessId)?.name ?? harnessId
  const isAutoRouter = models.find(model => model.id === modelId)?.isAutoRouter
  const setup = [harnessName, modelId && modelDisplay(modelId).name].filter(Boolean).join(" + ")
  const profile = matchingProfile(profiles, { harnessId, modelId }, preferredProfiles)
  const summary = [setup || "Choose a model", isAutoRouter && "Auto router", levels.label && `${levels.label} effort`].filter(Boolean).join(", ")
  const names = Object.keys(profiles ?? {}).sort((a, b) => a.localeCompare(b, "en"))
  const canSave = Boolean(profiles && onSaveProfile && !profile && harnesses.some(harness => harness.id === harnessId)
    && models.some(model => model.id === modelId && modelAvailableForHarness(model, harnessId)))
  const options = React.useMemo(() => modelsForHarness(models, harnessId).map(model => {
    const { name, provider } = modelDisplay(model.id)
    return {
      value: model.id, label: name, hint: provider, title: model.id, icon: <ModelLogo modelId={model.id} size={16} />, searchFirst: name.endsWith(" Latest"),
      badge: model.isAutoRouter ? { label: "Auto router", icon: <Route size={12} aria-hidden /> } : undefined,
    }
  }), [models, harnessId])

  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger type="button" className="search-select compact setup-trigger" disabled={disabled}
      aria-label={`Session setup, ${summary}`} title={[profile && `Profile: ${profile}`, modelId].filter(Boolean).join("\n") || undefined}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault()
          event.currentTarget.click()
        }
      }}>
      {harnessName && <span className="select-icon" aria-hidden><HarnessLogo harnessId={harnessId} size={15} /></span>}
      <span className="select-value">{setup || "Choose a model"}</span>
      {isAutoRouter && <ChoiceBadge label="Auto router" icon={<Route size={12} aria-hidden />} />}
      {levels.label && <span className="setup-effort">{levels.label}</span>}
      <ChevronDown size={14} aria-hidden />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="menu setup-menu" aria-label="Session setup" sideOffset={5} align="end" collisionPadding={10}>
        {(names.length > 0 || canSave) && <div className="setup-profiles" role="group" aria-label="Profiles">
          <span className="setup-label" aria-hidden>Profiles</span>
          {names.map(name => <button key={name} type="button" className="setup-chip" aria-pressed={name === profile}
            disabled={disabled || busy || profilesDisabled}
            onClick={() => { setOpen(false); if (name !== profile) void onApplyProfile(name) }}>
            <HarnessLogo harnessId={profiles![name].harnessId} size={14} />{name}
          </button>)}
          {canSave && <SaveProfile key={`${harnessId} ${modelId}`} profiles={profiles!} profile={{ harnessId, modelId }} onSave={onSaveProfile!} onLateFailure={onSaveFailed} />}
        </div>}
        {note && <p className="setup-note">{note}</p>}
        <div className="setup-panes">
          {harnesses.length > 0 && <div className="setup-harnesses" role="group" aria-label="Harness">
            {harnesses.map(harness => <button key={harness.id} type="button" aria-pressed={harness.id === harnessId}
              disabled={disabled || busy || harnessDisabled}
              onClick={() => { if (harness.id !== harnessId) onChangeHarness(harness.id) }}>
              <HarnessLogo harnessId={harness.id} size={16} /><span>{harness.name}</span>
              {harness.id === harnessId && <Check size={15} aria-hidden />}
            </button>)}
          </div>}
          <div className="setup-models">
            <SearchOptions key={harnessId} label="Model" options={options} value={modelId} disabled={disabled || busy || modelDisabled}
              onChoose={id => { if (id !== modelId) onChangeModel(id) }} />
          </div>
        </div>
        {levels.efforts.length > 0 && <EffortLevels levels={levels} disabled={disabled || busy} />}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}

function EffortLevels({ levels, disabled }: { levels: ReturnType<typeof useEffort>; disabled: boolean }) {
  const id = React.useId()
  const buttons = React.useRef<Array<HTMLButtonElement | null>>([])
  const choices = [null, ...levels.efforts]
  // A level this model does not accept selects nothing, so Default can still clear it.
  const selected = levels.shown === null ? 0 : levels.selectedIndex < 0 ? -1 : levels.selectedIndex + 1

  function choose(index: number) {
    if (disabled) return
    buttons.current[index]?.focus()
    if (index !== selected) levels.select(choices[index])
  }
  function handleKey(event: React.KeyboardEvent) {
    const target = {
      ArrowRight: selected + 1, ArrowDown: selected + 1, ArrowLeft: selected - 1, ArrowUp: selected - 1,
      Home: 0, End: choices.length - 1,
    }[event.key]
    if (target === undefined) return
    event.preventDefault()
    choose(Math.min(choices.length - 1, Math.max(0, target)))
  }

  return <div className="setup-effort-levels">
    <span className="setup-label" id={id}>Effort</span>
    <div role="radiogroup" aria-labelledby={id} onKeyDown={handleKey}>
      {/* Not `disabled` while saving: that would drop keyboard focus between arrow presses. */}
      {choices.map((effort, index) => <button key={effort ?? "default"} type="button" role="radio"
        ref={element => { buttons.current[index] = element }} aria-checked={index === selected} aria-disabled={disabled}
        tabIndex={index === Math.max(0, selected) ? 0 : -1} onClick={() => choose(index)}>
        {effort ? effortLabel(effort) : "Default"}
      </button>)}
    </div>
  </div>
}

function SaveProfile({ profiles, profile, onSave, onLateFailure }: {
  profiles: SessionProfiles
  profile: SessionProfile
  onSave: (name: string, profile: SessionProfile) => Promise<void>
  onLateFailure: (message: string) => void
}) {
  const [name, setName] = React.useState<string>()
  const [error, setError] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const errorId = React.useId()
  const mounted = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function save() {
    if (saving || name === undefined) return
    if (!profileNamePattern.test(name)) {
      return setError("Use 1–24 lowercase letters, numbers, hyphens or underscores, starting with a letter or number.")
    }
    if (Object.hasOwn(profiles, name)) return setError("That name is taken. Edit the existing profile in Settings.")
    setSaving(true)
    setError("")
    try { await onSave(name, profile) }
    catch (err) { (mounted.current ? setError : onLateFailure)(errorMessage(err)) }
    finally { setSaving(false) }
  }

  if (name === undefined) return <button type="button" className="setup-chip setup-save"
    onClick={() => setName(suggestProfileName(profiles, profile))}><Plus size={14} aria-hidden />Save as profile</button>
  return <>
    <span className="setup-name">
      <input autoFocus aria-label="Profile name" aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
        autoComplete="off" spellCheck={false} maxLength={24} value={name}
        onFocus={event => event.currentTarget.select()}
        onChange={event => { setName(event.target.value); setError("") }}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          void save()
        }} />
      <button type="button" className="setup-chip setup-save" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
    </span>
    {error && <p className="setup-error" id={errorId} role="alert">{error}</p>}
  </>
}
