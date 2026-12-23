import React from "react"
import { resolveSessionPreference, type HarnessEntry, type SessionPreference, type SessionProfiles } from "@moyai/shared"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { modelAfterHarnessChange, selectDraftDefaults, suggestedModels } from "../modelSelection"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { HarnessLogo } from "./HarnessLogo"
import { ErrorNotice, Field, errorMessage } from "./ManagementUI"
import { ProfilesSettings } from "./ProfilesSettings"
import { SearchSelect } from "./SearchSelect"

export function PersonalSessionDefaults({
  account, onAccountChange, harnesses, defaults, defaultLoading, defaultError, models, modelLoadFailed, modelsError = "",
  profiles, profileError = "", onProfilesChange, onRetryProfiles,
}: {
  account: GatewayAccount
  onAccountChange: AccountUpdate
  harnesses: HarnessEntry[]
  defaults?: SessionDefaults
  defaultLoading: boolean
  defaultError?: boolean
  models: ModelItem[]
  modelLoadFailed?: boolean
  modelsError?: string
  profiles?: SessionProfiles
  profileError?: string
  onProfilesChange: (profiles: SessionProfiles) => void
  onRetryProfiles: () => void
}) {
  // The pick being saved, shown right away. Wrapped because null is a real choice: the workspace default.
  const [pending, setPending] = React.useState<{ choice: SessionPreference | null }>()
  const [undo, setUndo] = React.useState<{ choice: SessionPreference | null }>()
  const [error, setError] = React.useState("")
  const queue = React.useRef<Promise<unknown>>(Promise.resolve())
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
    : !effective?.modelId ? "No harness and model are available."
    : ""
  const pair = !problem && effective ? effective : undefined

  async function choose(choice: SessionPreference | null) {
    const request = ++latest.current
    const isLatest = () => request === latest.current
    setPending({ choice }); setUndo(undefined); setError("")
    // Saves run in order so quick picks can't leave an older one stored.
    const save = queue.current.then(() => api.saveSessionPreference(account.directoryId ?? account.subject ?? account.id, choice))
    queue.current = save.catch(() => {})
    try {
      onAccountChange(await save)
      if (isLatest()) setUndo({ choice: current })
    } catch (err) {
      if (isLatest()) setError(errorMessage(err))
    } finally {
      if (isLatest()) setPending(undefined)
    }
  }

  const suggested = pair ? suggestedModels(models, pair.harnessId) : []
  const modelOptions = [
    ...suggested.map(({ id }) => ({ value: id, label: id, group: "Suggested" })),
    ...models.filter(model => !suggested.includes(model)).map(({ id }) => ({ value: id, label: id, group: "All models" })),
  ]

  return <>
    <section className="settings-section-group">
      <header>
        <h2 className="settings-subheading">Default for new sessions</h2>
        <p className="management-muted">Used on the web and in Slack. Saves as soon as you pick. Picks in the composer don’t change it.</p>
      </header>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {pair && <div className="session-pickers">
        <Field label="Harness">
          <SearchSelect label="Harness" value={pair.harnessId}
            options={harnesses.map(({ id, name }) => ({ value: id, label: name, icon: <HarnessLogo harnessId={id} size={15} /> }))}
            onChange={harnessId => void choose({ kind: "pair", harnessId, modelId: modelAfterHarnessChange(models, harnessId, pair.modelId) })} />
        </Field>
        <Field label="Model">
          <SearchSelect label="Model" value={pair.modelId} options={modelOptions}
            onChange={modelId => void choose({ kind: "pair", harnessId: pair.harnessId, modelId })} />
        </Field>
      </div>}
      <div className="session-default-status">
        <span role="status" className="management-muted">
          {problem || (pending ? "Saving…"
            : current && !personal ? "Your saved default isn’t available, so new sessions use the workspace default."
            : undo ? "Saved."
            : current ? "" : "Using the workspace default.")}
        </span>
        {undo && !pending && <button type="button" onClick={() => void choose(undo.choice)}>Undo</button>}
        {current && !pending && <button type="button" onClick={() => void choose(null)}>Use workspace default</button>}
      </div>
    </section>
    <ProfilesSettings profiles={profiles} loadError={profileError} onChanged={onProfilesChange} onRetry={onRetryProfiles}
      harnesses={harnesses} models={models} modelsError={modelsError} pair={pair}
      selected={current?.kind === "profile" ? current.id : undefined} onUse={id => void choose({ kind: "profile", id })} />
  </>
}
