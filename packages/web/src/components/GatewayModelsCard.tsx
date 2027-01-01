import React from "react"
import { Plus } from "lucide-react"
import {
  gatewayModelInput, gatewayProviderInput,
  type GatewayModelsView, type GatewayModelView, type GatewayProviderType, type GatewayProviderView,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, SearchField, Select, errorMessage, useLoad } from "./ManagementUI"
import { ProviderLogo } from "./ProviderLogo"
import { useGatewayTask } from "./gatewayActions"
import "./settings.css"
import "./gateway-models.css"

const SHOWN = 150
// Shown before anyone searches. Every other provider the gateway supports is one search away.
const FEATURED = [
  "openai", "anthropic", "azure", "bedrock", "vertex_ai", "gemini", "groq", "mistral", "xai", "deepseek",
  "openrouter", "together_ai", "fireworks_ai", "ollama", "cohere", "perplexity", "cerebras", "databricks",
  "nvidia_nim", "huggingface",
]
const target = (type: string, model: string) => model.startsWith(type + "/") ? model : type + "/" + model
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/**
 * Shows the providers and models already on the gateway and lets a gateway admin
 * add more without leaving Moyai. Everything is saved on the gateway with the
 * admin's own credential.
 */
export function GatewayModelsCard({ onChanged }: { onChanged: () => Promise<void> }) {
  const { data, error, refresh } = useLoad<GatewayModelsView>(api.gatewayModels)
  const [dialog, setDialog] = React.useState<{ kind: "provider" } | { kind: "models"; type: string }>()
  const [status, setStatus] = React.useState("")
  const [confirm, setConfirm] = React.useState("")
  const { busy, error: failure, run } = useGatewayTask()

  const finish = async (message: string, modelsChanged: boolean, next?: typeof dialog) => {
    setDialog(next)
    setConfirm("")
    setStatus(message)
    await refresh()
    // Pickers read the model list once per page load, so reload it after a change.
    if (modelsChanged) await onChanged().catch(() => {})
  }
  const remove = (key: string, label: string, task: () => Promise<unknown>, modelsChanged: boolean) => confirm === key
    ? <span className="management-actions">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run(async () => {
          await task()
          await finish(`${label} removed.`, modelsChanged)
        })}>Confirm removal</Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirm("")}>Cancel</Button>
      </span>
    : <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${label}`} disabled={busy} onClick={() => setConfirm(key)}>Remove</Button>
  const modelRows = (models: GatewayModelView[]) => models.length > 0 && <div className="gateway-model-rows">
    {models.map(model => <div key={model.id} className="gateway-model-row">
      <div><code>{model.name}</code><small>{model.target}{model.credential && ` · key ${model.credential}`}</small></div>
      {model.editable
        ? remove("model:" + model.id, model.name, () => api.removeGatewayModel(model.id), true)
        : <small>Set in gateway config</small>}
    </div>)}
  </div>

  const selected = dialog?.kind === "models" ? data?.providers.find(provider => provider.type === dialog.type) : undefined
  const other = data?.models.filter(model => !model.type) ?? []
  return <div className="settings-card">
    <div className="settings-card-body">
      <div className="management-heading">
        <div>
          <h3 className="settings-card-title">Models &amp; providers</h3>
          <p className="management-muted">Providers on your AI Gateway and the models they serve. Add a provider with its API key, then pick its models.</p>
        </div>
        {data && <Button type="button" onClick={() => { setStatus(""); setDialog({ kind: "provider" }) }}><Plus size={15} />Add provider</Button>}
      </div>
      {error && <p className="management-muted" role="status">{error}</p>}
      {failure && <ErrorNotice>{failure}</ErrorNotice>}
      {!data && !error && <p role="status" className="loading-hint">Loading providers…</p>}
      {data && !data.providers.length && !other.length && <p className="management-muted">No providers yet. Add one to start adding models.</p>}
      {data && <div className="gateway-providers">
        {data.providers.map(provider => {
          const models = data.models.filter(model => model.type === provider.type)
          return <section key={provider.type} className="gateway-provider" aria-label={provider.label}>
            <div className="gateway-provider-head">
              <ProviderLogo type={provider.type} label={provider.label} />
              <div><strong>{provider.label}</strong><small>{count(models.length, "model")}</small></div>
              <Button type="button" variant="outline" disabled={!provider.canAddModels}
                onClick={() => { setStatus(""); setDialog({ kind: "models", type: provider.type }) }}><Plus size={15} />Add models</Button>
            </div>
            {provider.credentials.length
              ? provider.credentials.map(key => <div key={key.name} className="gateway-key-row">
                  <span>Key <code>{key.name}</code>{key.apiBase && ` · ${key.apiBase}`}</span>
                  {remove("key:" + key.name, `Key ${key.name}`, () => api.removeGatewayProvider(key.name), false)}
                </div>)
              : <div className="gateway-key-row">Uses the key set in the gateway config.</div>}
            {modelRows(models)}
          </section>
        })}
        {other.length > 0 && <section className="gateway-provider" aria-label="Other models">
          <div className="gateway-provider-head">
            <ProviderLogo type="" label="Other" />
            <div><strong>Other models</strong><small>{count(other.length, "model")}</small></div>
          </div>
          {modelRows(other)}
        </section>}
      </div>}
      <span role="status" className="management-muted">{status}</span>
    </div>
    {dialog?.kind === "provider" && data && <ProviderDialog types={data.providerTypes} providers={data.providers}
      close={() => setDialog(undefined)}
      done={(type, label) => finish(`${label} added. Pick the models to turn on.`, false, { kind: "models", type })} />}
    {selected && data && <ModelsDialog provider={selected} existing={data.models} close={() => setDialog(undefined)}
      done={(added, problem) => finish(problem || `${count(added, "model")} added to ${selected.label}. Ready to pick in new sessions.`, added > 0)} />}
  </div>
}

function ProviderDialog({ types, providers, done, close }: {
  types: GatewayProviderType[]; providers: GatewayProviderView[]
  done: (type: string, label: string) => Promise<void>; close: () => void
}) {
  const [query, setQuery] = React.useState("")
  const [type, setType] = React.useState("")
  const [name, setName] = React.useState("")
  const [apiKey, setApiKey] = React.useState("")
  const [apiBase, setApiBase] = React.useState("")
  const { busy, error, run, clearError } = useGatewayTask()
  const chosen = types.find(entry => entry.id === type)
  const text = query.trim().toLowerCase()
  // Well-known providers come first. Searching reaches every provider the gateway supports.
  const offered = text
    ? types.filter(entry => entry.label.toLowerCase().includes(text) || entry.id.includes(text)).slice(0, 24)
    : FEATURED.flatMap(id => types.find(entry => entry.id === id) ?? [])
  const taken = new Set(providers.flatMap(provider => provider.credentials.map(key => key.name)))
  const defaultName = taken.has(type) ? type + "-2" : type
  const submit = () => run(async () => {
    const input = gatewayProviderInput.safeParse({
      name: name.trim() || defaultName, provider: type, apiKey, ...(apiBase.trim() && { apiBase: apiBase.trim() }),
    })
    if (!input.success) throw new Error("Enter a key name without spaces and the provider’s API key. The API base must be an http or https URL.")
    await api.addGatewayProvider(input.data)
    await done(type, chosen?.label ?? type)
  })
  return <ManagementDialog open wide title={chosen ? `Add ${chosen.label}` : "Add provider"}
    icon={chosen && <ProviderLogo type={chosen.id} label={chosen.label} size={36} />}
    description="The key is stored on your AI Gateway. Moyai doesn’t keep it or show it again."
    onOpenChange={open => { if (!open && !busy) close() }}
    footer={<>
      {chosen && <Button variant="ghost" disabled={busy} onClick={() => { setType(""); clearError() }}>Back</Button>}
      <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      {chosen && <Button type="submit" form="gateway-provider" disabled={busy || !apiKey.trim()}>{busy ? "Saving…" : "Save and pick models"}</Button>}
    </>}>
    {!chosen ? <div className="gateway-form">
      <SearchField value={query} onChange={setQuery} placeholder="Search providers" />
      <div className="gateway-provider-grid">
        {offered.map(entry => <button key={entry.id} type="button" title={entry.label} onClick={() => setType(entry.id)}>
          <ProviderLogo type={entry.id} label={entry.label} size={24} /><span>{entry.label}</span>
        </button>)}
      </div>
      {!offered.length && <p className="management-muted">No provider matches. Check the spelling.</p>}
      {!text && <p className="management-muted">Search to see all {types.length} providers your gateway supports.</p>}
    </div> : <form id="gateway-provider" className="gateway-form" onChange={clearError} onSubmit={event => { event.preventDefault(); void submit() }}>
      <Field label="API key">
        <input required type="password" autoComplete="new-password" maxLength={8192} disabled={busy}
          value={apiKey} onChange={event => setApiKey(event.target.value)} />
      </Field>
      <Field label="Key name (optional)" hint="How this key appears in Moyai and on the gateway.">
        <input pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]*" maxLength={128} autoComplete="off" spellCheck={false} disabled={busy}
          value={name} onChange={event => setName(event.target.value)} placeholder={defaultName} />
      </Field>
      <Field label="API base (optional)" hint="Only for self-hosted or OpenAI-compatible endpoints.">
        <input type="url" autoComplete="off" spellCheck={false} disabled={busy}
          value={apiBase} onChange={event => setApiBase(event.target.value)} placeholder="https://api.example.com/v1" />
      </Field>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>}
  </ManagementDialog>
}

function ModelsDialog({ provider, existing, done, close }: {
  provider: GatewayProviderView; existing: GatewayModelView[]
  done: (added: number, problem?: string) => Promise<void>; close: () => void
}) {
  const { type, label } = provider
  const loadCatalog = React.useCallback(() => api.gatewayModelCatalog(type), [type])
  const { data: catalog, error: catalogError } = useLoad(loadCatalog)
  const [query, setQuery] = React.useState("")
  const [picked, setPicked] = React.useState<string[]>([])
  const [credential, setCredential] = React.useState(provider.credentials[0]?.name ?? "")
  const { busy, error, run, clearError } = useGatewayTask()
  const added = React.useMemo(() => new Set(existing.filter(model => model.type === type).map(model => model.target)), [existing, type])
  const text = query.trim()
  const known = catalog?.models ?? []
  const matches = known.filter(id => id.toLowerCase().includes(text.toLowerCase()))
  const custom = text && !text.includes("*") && !known.includes(text) ? text : ""
  const toggle = (id: string) => { clearError(); setPicked(current => current.includes(id) ? current.filter(entry => entry !== id) : [...current, id]) }
  const row = (id: string, title: React.ReactNode) => {
    const have = added.has(target(type, id))
    return <label key={id} className="management-check">
      <input type="checkbox" disabled={busy || have} checked={have || picked.includes(id)} onChange={() => toggle(id)} />
      <span>{title}</span>{have && <small>Added</small>}
    </label>
  }
  const submit = () => run(async () => {
    let saved = 0
    try {
      for (const id of picked) {
        const input = gatewayModelInput.safeParse({
          name: id === "*" ? type + "/*" : id, provider: type, model: id, ...(credential && { credential }),
        })
        if (!input.success) throw new Error(`“${id}” isn’t a valid model ID.`)
        await api.addGatewayModel(input.data)
        saved++
      }
    } catch (cause) {
      // Keep what was saved and say where it stopped, so nobody re-adds models that went through.
      if (saved) return done(saved, `${count(saved, "model")} added, then the gateway stopped: ${errorMessage(cause)}`)
      throw cause
    }
    await done(saved)
  })
  return <ManagementDialog open wide title={`Add ${label} models`}
    icon={<ProviderLogo type={type} label={label} size={36} />}
    description="Pick from the models your gateway knows for this provider."
    onOpenChange={open => { if (!open && !busy) close() }}
    footer={<><Button variant="ghost" disabled={busy} onClick={close}>{existing.length && !picked.length ? "Done" : "Cancel"}</Button>
      <Button disabled={busy || !picked.length} onClick={() => void submit()}>
        {busy ? "Adding…" : picked.length ? `Add ${count(picked.length, "model")}` : "Add models"}</Button></>}>
    <div className="gateway-form">
      {provider.credentials.length > 1 && <Field label="Key">
        <Select disabled={busy} value={credential} onChange={event => setCredential(event.target.value)}>
          {provider.credentials.map(key => <option key={key.name} value={key.name}>{key.name}</option>)}
        </Select>
      </Field>}
      {!provider.credentials.length && <p className="management-muted">New models reuse the key this provider already has on the gateway.</p>}
      <SearchField value={query} onChange={setQuery} placeholder={`Search ${label} models or type a model ID`} />
      <div className="gateway-catalog" role="group" aria-label={`${label} models`}>
        {!text && row("*", <>All {label} models <code>{type}/*</code></>)}
        {custom && row(custom, <>Use <code>{custom}</code> as typed</>)}
        {matches.slice(0, SHOWN).map(id => row(id, id))}
        {!catalog && !catalogError && <p role="status" className="management-muted loading-hint">Loading models…</p>}
        {catalog && !matches.length && !custom && <p className="management-muted">No models match.</p>}
      </div>
      {matches.length > SHOWN && <p className="management-muted">Showing {SHOWN} of {matches.length}. Search to narrow the list.</p>}
      {catalogError && <p className="management-muted">Couldn’t load the gateway’s model list. Type a model ID to add it.</p>}
      {picked.length > 0 && <p className="management-muted">Selected: {picked.map(id => id === "*" ? `${type}/*` : id).join(", ")}</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </div>
  </ManagementDialog>
}
