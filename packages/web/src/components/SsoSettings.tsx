import React from "react"
import { ChevronRight, KeyRound } from "lucide-react"
import type { GatewayAuthMethod, SsoSettingsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { DEFAULT_SSO_SCOPES, DEFAULT_SSO_TEAM_CLAIM, TENANT_ID_PATTERN, entraConnection, entraFields, savedProvider, type SsoProvider } from "../ssoProviders"
import { ConnectEntra, EntraConnection, type EntraConnected } from "./ConnectEntra"
import { CopyValue, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage, useLoad } from "./ManagementUI"
import "./sso.css"

const docs = "https://github.com/BerriAI/moyai/blob/main/docs/"
const providers: Record<SsoProvider, { name: string; logo: React.ReactNode; guide?: string }> = {
  entra: {
    name: "Microsoft Entra ID (Azure AD)", guide: "connect-entra.md",
    logo: <svg viewBox="0 0 21 21" aria-hidden><path fill="#f25022" d="M0 0h10v10H0z" /><path fill="#7fba00" d="M11 0h10v10H11z" /><path fill="#00a4ef" d="M0 11h10v10H0z" /><path fill="#ffb900" d="M11 11h10v10H11z" /></svg>,
  },
  okta: {
    name: "Okta", guide: "connect-okta.md",
    logo: <svg viewBox="0 0 21 21" aria-hidden><circle cx="10.5" cy="10.5" r="7.5" fill="none" stroke="currentColor" strokeWidth="5" /></svg>,
  },
  other: { name: "Other OIDC provider", logo: <KeyRound aria-hidden /> },
}
const order: SsoProvider[] = ["entra", "okta", "other"]

function ProviderPicker({ onPick }: { onPick: (provider: SsoProvider) => void }) {
  return <>
    <h2 className="sso-question">Which identity provider does your team use?</h2>
    <div className="sso-providers">{order.map(id => <button type="button" key={id} onClick={() => onPick(id)}>
      <span className="sso-logo">{providers[id].logo}</span>
      <span>{providers[id].name}</span>
      <ChevronRight size={16} aria-hidden />
    </button>)}</div>
  </>
}

function Step({ title, children }: { title: string; children: React.ReactNode }) {
  return <li><h2>{title}</h2><div className="settings-card-body">{children}</div></li>
}

function ClientFields({ settings, entra = false }: { settings: SsoSettingsView; entra?: boolean }) {
  return <>
    <Field label={entra ? "Application (client) ID" : "Client ID"}>
      <input className="management-input" name="clientId" required defaultValue={settings.clientId} autoComplete="off" />
    </Field>
    <div>
      <Field label="Client secret" hint={settings.hasClientSecret ? "Leave blank to keep the saved secret." : entra ? "Use the secret’s Value, not its ID." : "Leave blank for a public client."}>
        <input className="management-input" name="clientSecret" type="password" autoComplete="off" required={entra && !settings.hasClientSecret} placeholder={settings.hasClientSecret ? "••••••••••••" : ""} />
      </Field>
      {!entra && settings.hasClientSecret && <label className="management-check"><input type="checkbox" name="removeClientSecret" /> Remove the saved secret</label>}
    </div>
  </>
}

function EntraSteps({ settings, method }: { settings: SsoSettingsView; method?: GatewayAuthMethod }) {
  const tokenExchange = method === "token-exchange"
  const saved = entraFields(settings)
  const [perPerson, setPerPerson] = React.useState(tokenExchange || Boolean(saved?.apiScope))
  return <>
    <Step title="Register Moyai in Entra">
      <ol className="sso-instructions">
        <li>In <a href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noreferrer">App registrations</a>, choose <b>New registration</b>.</li>
        <li>Choose <b>Accounts in this organizational directory only</b>.</li>
        <li>Under <b>Redirect URI</b>, choose <b>Web</b> and paste this URI.</li>
      </ol>
      <CopyValue label="Redirect URI" value={settings.callbackUrl} />
    </Step>
    <Step title="Paste the app’s details">
      <div className="settings-form-grid">
        <Field label="Directory (tenant) ID">
          <input className="management-input" name="tenantId" required pattern={TENANT_ID_PATTERN} title="Use the tenant ID, not a domain name." defaultValue={saved?.tenantId} autoComplete="off" placeholder="00000000-0000-0000-0000-000000000000" />
        </Field>
        <ClientFields settings={settings} entra />
      </div>
    </Step>
    <Step title="Send groups as teams">
      <ol className="sso-instructions">
        <li>In <b>Token configuration</b>, add a groups claim for <b>Groups assigned to the application</b>.</li>
        <li>In <b>Enterprise apps</b>, assign one group per team.</li>
        <li>Use each group’s object ID as its LiteLLM team ID.</li>
      </ol>
    </Step>
    <Step title="Choose how Moyai calls LiteLLM">
      <fieldset className="sso-choice"><legend className="sr-only">How Moyai calls LiteLLM</legend>
        <label><input type="radio" name="gatewayAccess" checked={!perPerson} disabled={tokenExchange} onChange={() => setPerPerson(false)} /><strong>With one shared key</strong></label>
        <label><input type="radio" name="gatewayAccess" checked={perPerson} onChange={() => setPerPerson(true)} /><span><strong>As the person signed in</strong><small>Needs a second Entra app. <a href={`${docs}connect-entra.md#3-let-litellm-accept-entra-tokens-token-exchange-only`} target="_blank" rel="noreferrer">See the steps</a></small></span></label>
      </fieldset>
      {perPerson && <Field label="LiteLLM API scope">
        <input className="management-input" name="apiScope" required pattern="\S+" title="Enter one scope, without spaces." defaultValue={saved?.apiScope} autoComplete="off" placeholder="api://<LiteLLM app ID>/access_as_user" />
      </Field>}
      {perPerson && !tokenExchange && <p className="management-muted">Next, choose <b>Token exchange</b> in Settings → AI Gateway.</p>}
      {!perPerson && method === "personal-key" && <p className="management-muted">Next, choose <b>Service account token</b> in Settings → AI Gateway. Personal keys don’t work with SSO.</p>}
    </Step>
  </>
}

function OidcSteps({ provider, settings }: { provider: "okta" | "other"; settings: SsoSettingsView }) {
  const okta = provider === "okta"
  return <>
    <Step title={okta ? "Create an app in Okta" : "Create an app in your provider"}>
      {okta ? <ol className="sso-instructions">
        <li>Create an <b>OIDC Web Application</b>.</li>
        <li>Turn on the <b>Authorization Code</b> and <b>Refresh Token</b> grants.</li>
        <li>Paste this redirect URI and assign your team.</li>
      </ol> : <p className="management-muted">Use the authorization code flow and this redirect URI.</p>}
      <CopyValue label="Redirect URI" value={settings.callbackUrl} />
    </Step>
    <Step title="Paste the app’s details">
      <div className="settings-form-grid">
        <Field label="Issuer URL"><input className="management-input" name="issuer" type="url" required defaultValue={settings.issuer} placeholder={okta ? "https://example.okta.com/oauth2/default" : "https://idp.example.com"} /></Field>
        <ClientFields settings={settings} />
      </div>
    </Step>
    <Step title="Send groups as teams">
      <Field label="Team claim" hint="Its value must match the LiteLLM team ID."><input className="management-input" name="teamClaim" required defaultValue={settings.teamClaim} /></Field>
      <details className="management-details">
        <summary>Advanced</summary>
        <div className="settings-form-grid">
          <Field label="Scopes"><input className="management-input" name="scopes" defaultValue={settings.scopes} /></Field>
          <Field label="Audience" hint="Only if your gateway expects one."><input className="management-input" name="audience" defaultValue={settings.audience} /></Field>
        </div>
      </details>
    </Step>
  </>
}

export function SsoSettings() {
  const { data: settings, setData, error } = useLoad<SsoSettingsView>(api.ssoSettings)
  const { data: gateway, error: gatewayError } = useLoad(api.gatewaySettings)
  const [picked, setPicked] = React.useState<SsoProvider | "choose">()
  const [manual, setManual] = React.useState(false)
  const [connected, setConnected] = React.useState<EntraConnected>()
  const [justEnabled, setJustEnabled] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const [confirmRemove, setConfirmRemove] = React.useState(false)
  const [removeError, setRemoveError] = React.useState("")

  const current = settings?.configured ? savedProvider(settings) : undefined
  const provider = picked === "choose" ? undefined : picked ?? current
  const switching = provider !== current
  // Another provider starts blank. The saved connection stays active until the new one is saved.
  const values = settings && switching
    ? { ...settings, issuer: "", clientId: "", hasClientSecret: false, scopes: DEFAULT_SSO_SCOPES, teamClaim: DEFAULT_SSO_TEAM_CLAIM, audience: "" }
    : settings

  function show(next?: SsoProvider | "choose") {
    setPicked(next); setManual(false); setConnected(undefined); setSaveError(""); setSaved(false); setJustEnabled(false)
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const text = (key: string) => String(form.get(key) ?? "").trim()
    const connection = provider === "entra" ? entraConnection(text("tenantId"), text("apiScope"))
      : { issuer: text("issuer"), scopes: text("scopes"), teamClaim: text("teamClaim"), audience: text("audience") }
    const clientSecret = text("clientSecret") || undefined
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      const next = await api.saveSso({
        ...connection, clientId: text("clientId"), clientSecret,
        // The form shows no saved secret while switching, so a blank one must not keep the old value.
        removeClientSecret: form.get("removeClientSecret") === "on" || (switching && !clientSecret),
      })
      setJustEnabled(!settings?.configured); setSaved(true); setData(next); setPicked(undefined); setConnected(undefined)
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  async function remove() {
    setBusy(true); setRemoveError("")
    try { setData(await api.clearSso()); setConfirmRemove(false); show() } catch (err) { setRemoveError(errorMessage(err)) } finally { setBusy(false) }
  }

  const askRemove = () => { setRemoveError(""); setConfirmRemove(true) }
  const guided = provider === "entra" && !manual

  return <section className="settings-section">
    <PanelHeader title="Single sign-on">
      {settings?.configured && <span className="management-status active">Enabled</span>}
    </PanelHeader>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {settings && !provider && <>
      <ProviderPicker onPick={show} />
      {settings.configured && <div><Button variant="outline" onClick={() => show()}>Cancel</Button></div>}
    </>}
    {/* The Entra steps depend on the gateway method, but a gateway error must not block SSO setup. */}
    {settings && values && provider && (gateway || gatewayError) && <>
      {justEnabled && <div className="sso-check">
        <h2>SSO is on. Test it now.</h2>
        <p className="management-muted">Sign in from a private window. If it fails, use this link to sign in with your password.</p>
        <CopyValue label="Password sign-in" value={`${new URL(settings.callbackUrl).origin}/?local`} />
      </div>}
      <div className="sso-provider">
        <span className="sso-logo">{providers[provider].logo}</span><strong>{providers[provider].name}</strong>
        {providers[provider].guide && <a href={docs + providers[provider].guide} target="_blank" rel="noreferrer">Full guide</a>}
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => show("choose")}>Change provider</Button>
      </div>
      {guided && (picked
        ? <ConnectEntra onManual={() => setManual(true)} onConnected={result => { show(); setConnected(result); setData(result.settings) }} />
        : <EntraConnection settings={settings} result={connected} busy={busy} onEdit={() => setManual(true)} onRemove={askRemove} />)}
      {!guided && <form className="settings-card" onSubmit={save} key={`${provider}:${settings.updatedAt ?? "new"}`}>
        <ol className="sso-steps">
          {provider === "entra" ? <EntraSteps settings={values} method={gateway?.method} /> : <OidcSteps provider={provider} settings={values} />}
        </ol>
        {saveError && <div className="settings-card-body"><ErrorNotice>{saveError}</ErrorNotice></div>}
        <footer className="settings-card-footer">
          <span role="status" className="management-muted">{saved && !justEnabled ? "Changes saved." : ""}</span>
          {settings.configured && !switching && <Button type="button" variant="outline" disabled={busy} onClick={askRemove}>Turn off SSO</Button>}
          <Button type="submit" disabled={busy}>{busy ? "Checking…" : settings.configured ? "Save changes" : "Enable SSO"}</Button>
        </footer>
      </form>}
    </>}
    {confirmRemove && <ManagementDialog open onOpenChange={open => { if (!open && !busy) setConfirmRemove(false) }} title="Turn off single sign-on?"
      description="People who use SSO are signed out and can no longer sign in until you turn it back on. Password accounts keep working."
      footer={<><Button variant="outline" disabled={busy} onClick={() => setConfirmRemove(false)}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={() => void remove()}>Turn off SSO</Button></>}>
      {removeError ? <ErrorNotice>{removeError}</ErrorNotice> : <p className="management-muted">Your saved settings are removed.</p>}
    </ManagementDialog>}
  </section>
}
