import React from "react"
import { Check } from "lucide-react"
import { modelAvailableForHarness, resolveSessionPreference, type HarnessEntry, type ReasoningEffort, type SessionPreference, type SessionProfiles } from "@moyai/shared"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { modelAfterHarnessChange, modelLabel, selectDraftDefaults, suggestedModels } from "../modelSelection"
import { EffortSelect } from "./EffortSelect"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { HarnessLogo } from "./HarnessLogo"
import { ErrorNotice, Field, PanelHeader, SettingsGroup, errorMessage } from "./ManagementUI"
import { ModelLogo } from "./ModelLogo"
import { SearchSelect } from "./SearchSelect"

// Saves run in order per account, even after leaving and reopening the page, so an older pick can't replace a newer one.
const saveQueues = new Map<string, Promise<unknown>>()

export function PersonalSessionDefaults({
  account, onAccountChange, harnesses, defaults, defaultLoading, defaultError, models, modelLoadFailed,
  profiles, profileError,
}: {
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
  // The pick being saved, shown right away. Wrapped because null is a real choice: the workspace default.
  const [pending, setPending] = React.useState<{ choice: SessionPreference | null }>()
  const [undo, setUndo] = React.useState<{ choice: SessionPreference | null }>()
  const [error, setError] = React.useState("")
  // The preference the server last confirmed, including saves begun before this page was reopened.
  const confirmed = React.useRef<SessionPreference | null>(null)
  confirmed.current = account.sessionPreference ?? null
  const latest = React.useRef(0)

  const current = pending ? pending.choice : account.sessionPreference ?? null
  const waitingForPreset = current?.kind === "profile" && !profiles
  const personal = defaults && resolveSessionPreference(current, defaults,
    id => harnesses.some(harness => harness.id === id), models, profiles)
  const resolved = personal ?? defaults
  const effective = resolved && selectDraftDefaults(models, resolved)
  const problem = defaultError ? "Couldn’t load harnesses, so your default can’t be shown."
    : modelLoadFailed ? "Couldn’t load models, so your default can’t be shown."
    : waitingForPreset && profileError ? "Couldn’t load presets, so your default can’t be shown."
    : defaultLoading || waitingForPreset ? "Loading your default…"
    : !effective || !harnesses.length || !models.length ? "No harness and model are available."
    : ""
  // modelId is empty when the catalog has nothing for this harness. The pickers stay so the user can choose another.
  const pair = !problem && effective ? effective : undefined

  async function choose(choice: SessionPreference | null) {
    const request = ++latest.current
    const isLatest = () => request === latest.current
    setPending({ choice }); setError("")
    const accountId = account.directoryId ?? account.subject ?? account.id
    const save = (saveQueues.get(accountId) ?? Promise.resolve()).then(() => api.saveSessionPreference(accountId, choice))
    saveQueues.set(accountId, save.catch(() => {}))
    try {
      const update = await save
      setUndo({ choice: confirmed.current })
      onAccountChange(update)
    } catch (err) {
      if (isLatest()) setError(errorMessage(err))
    } finally {
      if (isLatest()) setPending(undefined)
    }
  }

  // The effort is saved with the default that names this model: the chosen preset, or the harness and model pair.
  const effort = personal?.reasoningEffort
  const chooseEffort = (reasoningEffort: ReasoningEffort | undefined) => pair && choose(current?.kind === "profile"
    ? { ...current, reasoningEffort }
    : { kind: "pair", harnessId: pair.harnessId, modelId: pair.modelId, reasoningEffort })

  const presets = Object.entries(profiles ?? {}).sort(([a], [b]) => a.localeCompare(b, "en"))
  const suggested = pair ? suggestedModels(models, pair.harnessId) : []
  const offered = pair ? models.filter(model => modelAvailableForHarness(model, pair.harnessId)) : []
  const modelOptions = [
    ...suggested.map(({ id }) => ({ value: id, label: modelLabel(id), icon: <ModelLogo modelId={id} />, group: "Suggested" })),
    ...offered.filter(model => !suggested.includes(model)).map(({ id }) => ({ value: id, label: modelLabel(id), icon: <ModelLogo modelId={id} />, group: "All models" })),
  ]

  return <section className="settings-section">
    <PanelHeader as="h2" title="Default for new sessions"
      description="Used on the web and in Slack, with the reasoning effort you pick for the model. Saves as soon as you pick. Picks in the composer don’t change it." />
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <SettingsGroup>
    {pair && <div className="setting-row session-pickers">
      <Field label="Harness">
        <SearchSelect label="Harness" value={pair.harnessId}
          options={harnesses.map(({ id, name }) => ({ value: id, label: name, icon: <HarnessLogo harnessId={id} size={15} /> }))}
          onChange={harnessId => {
            const modelId = modelAfterHarnessChange(models, harnessId, pair.modelId)
            // Another model starts at its own default effort.
            void choose({ kind: "pair", harnessId, modelId, reasoningEffort: modelId === pair.modelId ? effort : undefined })
          }} />
      </Field>
      <Field label="Model">
        <SearchSelect label="Model" value={pair.modelId} options={modelOptions}
          onChange={modelId => void choose({ kind: "pair", harnessId: pair.harnessId, modelId })} />
      </Field>
      {pair.modelId && <EffortSelect modelId={pair.modelId} value={effort ?? null} onChange={value => chooseEffort(value ?? undefined)} />}
    </div>}
    {presets.length > 0 && <div className="setting-row preset-list" role="group" aria-label="Use a preset">
      <span className="management-muted">Or use a preset</span>
      {presets.map(([name, { harnessId, modelId }]) => {
        const selected = current?.kind === "profile" && current.id === name
        const harness = harnesses.find(({ id }) => id === harnessId)
        // An empty catalog is loading or failed to load, which says nothing about this preset.
        const available = (!harnesses.length || harness) && (!models.length || models.some(model => model.id === modelId && modelAvailableForHarness(model, harnessId)))
        return <button key={name} type="button" className="preset-use" aria-pressed={selected} disabled={!available || defaultLoading}
          title={`${harness?.name ?? harnessId} · ${modelLabel(modelId)}${available ? "" : " (unavailable)"}`}
          onClick={() => { if (!selected) void choose({ kind: "profile", id: name }) }}>
          <HarnessLogo harnessId={harnessId} size={15} />
          <span>{name}</span>
          {selected && <Check size={14} aria-hidden />}
        </button>
      })}
    </div>}
    <div className="setting-row session-default-status">
      <span role="status" className="management-muted">
        {problem || (pending ? "Saving…"
          : current && !personal ? "Your saved default isn’t available, so new sessions use the workspace default."
          : !pair?.modelId ? "No model is available for this harness. Pick another."
          : error ? ""
          : undo ? "Saved."
          : current ? "" : "Using the workspace default.")}
      </span>
      {undo && !pending && <button type="button" onClick={() => void choose(undo.choice)}>Undo</button>}
      {current && !pending && <button type="button" onClick={() => void choose(null)}>Use workspace default</button>}
    </div>
    </SettingsGroup>
  </section>
}
