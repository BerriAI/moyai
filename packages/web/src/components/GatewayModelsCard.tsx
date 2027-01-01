import React from "react"
import { Plus } from "lucide-react"
import {
  GATEWAY_PROVIDER_TYPES, gatewayModelInput, gatewayProviderInput,
  type GatewayModelsView, type GatewayProviderView,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, Select, useLoad } from "./ManagementUI"
import { useGatewayTask } from "./gatewayActions"
import "./settings.css"

const providerLabel = (id: string) => GATEWAY_PROVIDER_TYPES.find(entry => entry.id === id)?.label ?? id

/**
 * Lets a gateway admin add providers and the models they serve without leaving
 * Moyai. Everything is saved on the gateway with the admin's own credential.
 */
export function GatewayModelsCard({ onChanged }: { onChanged: () => Promise<void> }) {
  const { data, error, refresh } = useLoad<GatewayModelsView>(api.gatewayModels)
  const [dialog, setDialog] = React.useState<"provider" | "model">()
  const [status, setStatus] = React.useState("")
  const [confirm, setConfirm] = React.useState("")
  const { busy, error: failure, run } = useGatewayTask()

  const finish = async (message: string, modelsChanged: boolean) => {
    setDialog(undefined)
    setConfirm("")
    setStatus(message)
    await refresh()
    // Pickers read the model list once per page load, so reload it after a change.
    if (modelsChanged) await onChanged().catch(() => {})
  }
  const remove = (key: string, label: string, task: () => Promise<unknown>, modelsChanged: boolean) => confirm === key
    ? <span className="management-actions">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
          await task()
          await finish(`${label} removed.`, modelsChanged)
        })}>Confirm removal</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirm("")}>Cancel</Button>
      </span>
    : <Button type="button" variant="outline" aria-label={`Remove ${label}`} disabled={busy} onClick={() => setConfirm(key)}>Remove</Button>

  return <div className="settings-card">
    <div className="settings-card-body">
      <h3 className="settings-card-title">Models &amp; providers</h3>
      <p className="management-muted">Add a provider with its API key, then add the models it serves. They are saved on your AI Gateway and work everywhere the gateway is used.</p>
      {error && <p className="management-muted" role="status">{error}</p>}
      {failure && <ErrorNotice>{failure}</ErrorNotice>}
      {!data && !error && <p role="status" className="loading-hint">Loading models…</p>}
      {data && <>
        <div className="management-heading">
          <div><strong>Providers</strong></div>
          <Button type="button" variant="outline" onClick={() => { setStatus(""); setDialog("provider") }}><Plus size={15} />Add provider</Button>
        </div>
        {data.providers.length ? <table className="settings-table">
          <thead><tr><th>Name</th><th>Provider</th><th>Action</th></tr></thead>
          <tbody>{data.providers.map(provider => <tr key={provider.name}>
            <td><code>{provider.name}</code></td>
            <td>{providerLabel(provider.provider)}{provider.apiBase && <span className="muted"> · {provider.apiBase}</span>}</td>
            <td>{remove("provider:" + provider.name, provider.name, () => api.removeGatewayProvider(provider.name), false)}</td>
          </tr>)}</tbody>
        </table> : <p className="management-muted">No providers yet. Add one to start adding models.</p>}

        <div className="management-heading">
          <div><strong>Models</strong></div>
          <Button type="button" variant="outline" disabled={!data.providers.length}
            title={data.providers.length ? undefined : "Add a provider first."}
            onClick={() => { setStatus(""); setDialog("model") }}><Plus size={15} />Add model</Button>
        </div>
        {data.models.length ? <table className="settings-table">
          <thead><tr><th>Name</th><th>Calls</th><th>Action</th></tr></thead>
          <tbody>{data.models.map(model => <tr key={model.id}>
            <td><code>{model.name}</code></td>
            <td>{model.target}{model.provider && <span className="muted"> · {model.provider}</span>}</td>
            <td>{model.editable
              ? remove("model:" + model.id, model.name, () => api.removeGatewayModel(model.id), true)
              : <span className="muted">Set in gateway config</span>}</td>
          </tr>)}</tbody>
        </table> : <p className="management-muted">No models yet.</p>}
      </>}
      <span role="status" className="management-muted">{status}</span>
    </div>
    {dialog === "provider" && <ProviderDialog close={() => setDialog(undefined)}
      done={name => finish(`${name} added. Now add the models it serves.`, false)} />}
    {dialog === "model" && data && <ModelDialog providers={data.providers} close={() => setDialog(undefined)}
      done={name => finish(`${name} added. It is ready to pick in new sessions.`, true)} />}
  </div>
}

function ProviderDialog({ done, close }: { done: (name: string) => Promise<void>; close: () => void }) {
  const [provider, setProvider] = React.useState("openai")
  const [name, setName] = React.useState("")
  const [apiKey, setApiKey] = React.useState("")
  const [apiBase, setApiBase] = React.useState("")
  const { busy, error, run, clearError } = useGatewayTask()
  const submit = () => run(async () => {
    const input = gatewayProviderInput.safeParse({
      name: name.trim() || provider, provider: provider.trim(), apiKey, ...(apiBase.trim() && { apiBase: apiBase.trim() }),
    })
    if (!input.success) throw new Error("Enter a name without spaces, a provider and its API key. The API base must be an http or https URL.")
    await api.addGatewayProvider(input.data)
    await done(input.data.name)
  })
  return <ManagementDialog open title="Add provider" description="The key is stored on your AI Gateway. Moyai doesn’t keep it or show it again."
    onOpenChange={open => { if (!open && !busy) close() }}
    footer={<><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button type="submit" form="gateway-provider" disabled={busy || !apiKey.trim()}>{busy ? "Saving…" : "Add provider"}</Button></>}>
    <form id="gateway-provider" className="gateway-form" onChange={clearError} onSubmit={event => { event.preventDefault(); void submit() }}>
      <Field label="Provider" hint="Pick one, or type any LiteLLM provider ID.">
        <input required list="gateway-provider-types" autoComplete="off" spellCheck={false} disabled={busy}
          value={provider} onChange={event => setProvider(event.target.value)} />
        <datalist id="gateway-provider-types">
          {GATEWAY_PROVIDER_TYPES.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
        </datalist>
      </Field>
      <Field label="Name (optional)" hint="How this provider appears in Moyai. Defaults to the provider ID.">
        <input pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]*" maxLength={128} autoComplete="off" spellCheck={false} disabled={busy}
          value={name} onChange={event => setName(event.target.value)} placeholder={provider} />
      </Field>
      <Field label="API key">
        <input required type="password" autoComplete="new-password" maxLength={8192} disabled={busy}
          value={apiKey} onChange={event => setApiKey(event.target.value)} />
      </Field>
      <Field label="API base (optional)" hint="Only for self-hosted or OpenAI-compatible endpoints.">
        <input type="url" autoComplete="off" spellCheck={false} disabled={busy}
          value={apiBase} onChange={event => setApiBase(event.target.value)} placeholder="https://api.example.com/v1" />
      </Field>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

function ModelDialog({ providers, done, close }: {
  providers: GatewayProviderView[]; done: (name: string) => Promise<void>; close: () => void
}) {
  const [provider, setProvider] = React.useState(providers[0]?.name ?? "")
  const [model, setModel] = React.useState("")
  const [name, setName] = React.useState("")
  const { busy, error, run, clearError } = useGatewayTask()
  const submit = () => run(async () => {
    const input = gatewayModelInput.safeParse({ name: name.trim() || model.trim(), provider, model: model.trim() })
    if (!input.success) throw new Error("Pick a provider and enter the provider’s model ID.")
    await api.addGatewayModel(input.data)
    await done(input.data.name)
  })
  return <ManagementDialog open title="Add model" onOpenChange={open => { if (!open && !busy) close() }}
    footer={<><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button type="submit" form="gateway-model" disabled={busy || !model.trim()}>{busy ? "Saving…" : "Add model"}</Button></>}>
    <form id="gateway-model" className="gateway-form" onChange={clearError} onSubmit={event => { event.preventDefault(); void submit() }}>
      <Field label="Provider">
        <Select required disabled={busy} value={provider} onChange={event => setProvider(event.target.value)}>
          {providers.map(entry => <option key={entry.name} value={entry.name}>{entry.name} ({providerLabel(entry.provider)})</option>)}
        </Select>
      </Field>
      <Field label="Provider model ID" hint="The ID the provider uses, for example gpt-4o. Use * to serve every model from this provider.">
        <input required maxLength={200} autoComplete="off" spellCheck={false} disabled={busy}
          value={model} onChange={event => setModel(event.target.value)} />
      </Field>
      <Field label="Name in Moyai (optional)" hint="What people pick in the model menu. Defaults to the provider model ID.">
        <input maxLength={200} autoComplete="off" spellCheck={false} disabled={busy}
          value={name} onChange={event => setName(event.target.value)} placeholder={model} />
      </Field>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}
