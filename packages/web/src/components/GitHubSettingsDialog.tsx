import React from "react"
import { ExternalLink } from "lucide-react"
import type { GitHubSettings, GitHubSettingsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { CopyValue } from "./IntegrationsPanel"

const personal: Extract<GitHubSettings, { mode: "oauth" }> = { mode: "oauth", clientType: "github_app", clientId: "", clientSecret: "", githubMcp: false }
const shared: GitHubSettings = { mode: "app", organization: "", appId: "", appSlug: "", privateKey: "" }

// GitHub accepts registrations as a top-level form POST. Send only the
// server-generated manifest, never fields from the credentials form.
function registerOnGitHub(url: string, manifest: object) {
  const form = document.createElement("form")
  form.method = "post"
  form.action = url
  const input = document.createElement("input")
  input.type = "hidden"
  input.name = "manifest"
  input.value = JSON.stringify(manifest)
  form.appendChild(input)
  document.body.appendChild(form)
  form.submit()
  form.remove()
}

export function GitHubSettingsDialog({ view, close, saved }: { view: GitHubSettingsView; close: () => void; saved: () => void }) {
  const initialSetup = view.settings.mode === "disabled" && !view.locked
  const [draft, setDraft] = React.useState<GitHubSettings>(initialSetup ? personal : view.settings)
  const [createApp, setCreateApp] = React.useState(initialSetup)
  const [organization, setOrganization] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [message, setMessage] = React.useState("")
  const locked = view.locked || Boolean(view.setupError)
  const registering = draft.mode === "oauth" && createApp
  const savedClient = view.settings.mode === "oauth" ? view.settings : null
  const reuseSecret = draft.mode === "oauth" && draft.clientType === savedClient?.clientType && draft.clientId === savedClient.clientId
  function change(next: GitHubSettings) {
    setMessage("")
    setError("")
    setDraft(next)
  }
  function selectRegistration(value: string) {
    setCreateApp(value === "create")
    if (value === savedClient?.clientType) {
      change(savedClient)
      return
    }
    change({ ...personal, clientType: value === "oauth_app" ? "oauth_app" : "github_app" })
  }
  async function submit(test: boolean) {
    if (locked || busy) return
    setError("")
    setMessage("")
    setBusy(true)
    let popup: Window | null = null
    try {
      if (registering) {
        const { url, manifest } = await api.startGitHubRegistration(view.revision, organization, draft.githubMcp)
        registerOnGitHub(url, manifest)
        return
      }
      if (!test) {
        await api.saveGitHubSettings(draft, view.revision)
        saved()
        return
      }
      if (draft.mode === "oauth") {
        popup = window.open("about:blank", "_blank")
        if (!popup) throw new Error("Allow pop-ups to test GitHub authorization.")
        popup.opener = null
      }
      const result = await api.testGitHubSettings(draft, view.revision)
      if (result.url && popup) popup.location.replace(result.url)
      setMessage(result.message ?? "Complete the test in the GitHub tab, then return here to save.")
    } catch (e) {
      popup?.close()
      setError(errorMessage(e))
    } finally { setBusy(false) }
  }

  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }} title="Configure GitHub"
    description="Choose how agents access repositories across this Moyai deployment."
    footer={<>
      {view.settings.mode !== "disabled" && !locked && draft.mode !== "disabled" && <Button variant="ghost" disabled={busy} className="github-disable" onClick={() => change({ mode: "disabled" })}>Disable</Button>}
      <Button variant="outline" disabled={busy} onClick={close}>{locked ? "Close" : "Cancel"}</Button>
      {!locked && !registering && draft.mode !== "disabled" && <Button variant="outline" form="github-settings" type="submit" value="test" disabled={busy}>Test connection</Button>}
      {!locked && <Button form="github-settings" type="submit" value="save" disabled={busy}>
        {registering ? <>Create GitHub App <ExternalLink size={14} /></> : draft.mode === "disabled" ? "Disable GitHub" : "Save"}
      </Button>}
    </>}>
    <form id="github-settings" className="github-settings" onSubmit={event => {
      event.preventDefault()
      const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
      void submit(submitter?.value === "test")
    }}>
      {view.locked && <p className="management-muted">Your deployment manages GitHub through MOYAI_GITHUB_AUTH_MODE.</p>}
      {view.setupError && !view.locked && <ErrorNotice>{view.setupError}</ErrorNotice>}
      {!view.persistent && !locked && <ErrorNotice>In-memory mode keeps settings and connections only until restart. Configure DATABASE_URL for persistent storage.</ErrorNotice>}
      {draft.mode === "disabled" ? <p>{locked ? "GitHub is disabled." : "Disable GitHub for everyone on the next agent turn? Users will need to reconnect if you enable OAuth again."}</p> :
        <fieldset disabled={locked || busy}>
          <div className="github-options">
            <label><input type="radio" name="mode" checked={draft.mode === "oauth"} onChange={() => selectRegistration(savedClient?.clientType ?? "create")} />
              <span>Per-user OAuth <small>Each user connects their GitHub account and works with their own permissions.</small></span></label>
            <label><input type="radio" name="mode" checked={draft.mode === "app"} onChange={() => change(view.settings.mode === "app" ? view.settings : shared)} />
              <span>Shared GitHub App <small>Everyone can access the repositories granted to the installation.</small></span></label>
          </div>
          {draft.mode === "oauth" ? <>
            <Field label="GitHub registration">
              <select value={registering ? "create" : draft.clientType} onChange={e => selectRegistration(e.target.value)}>
                <option value="create">Create a new GitHub App</option>
                <option value="github_app">Use an existing GitHub App</option>
                <option value="oauth_app">Use an OAuth App</option>
              </select>
            </Field>
            {registering ? <>
              <Field label="GitHub organization" hint="Leave blank to register the app under your personal account.">
                <input autoComplete="off" placeholder="e.g. octo-org" maxLength={39} value={organization} onChange={e => setOrganization(e.target.value)} />
              </Field>
              <p className="management-muted">Name the private app on GitHub. Moyai saves its credentials automatically. When you install it, choose which repositories allow the app to read and write code and pull requests.</p>
            </> : <ExistingRegistration client={draft} callbackUrl={view.callbackUrl} reuseSecret={reuseSecret} change={change} />}
            <label className="github-mcp"><input type="checkbox" checked={draft.githubMcp} onChange={e => change({ ...draft, githubMcp: e.target.checked })} />Use GitHub’s hosted MCP server with compatible agents</label>
          </> : <>
            <Field label="Organization"><input required placeholder="acme" value={draft.organization} onChange={e => change({ ...draft, organization: e.target.value })} /></Field>
            <div className="github-app-fields">
              <Field label="App ID"><input required inputMode="numeric" pattern="[0-9]+" value={draft.appId} onChange={e => change({ ...draft, appId: e.target.value })} /></Field>
              <Field label="App slug"><input required placeholder="acme-moyai" value={draft.appSlug} onChange={e => change({ ...draft, appSlug: e.target.value })} /></Field>
            </div>
            <Field label="Private key (PEM)" hint="GitHub verifies the key before Moyai saves it.">
              <textarea required autoComplete="off" spellCheck={false} value={draft.privateKey} onChange={e => change({ ...draft, privateKey: e.target.value })} />
            </Field>
          </>}
          {!locked && view.settings.mode !== "disabled" && <p className="management-muted">
            {registering ? "Creating this app replaces the current configuration when GitHub redirects you back." : "Saving replaces the current configuration."}
            {view.settings.mode === "oauth" && " Users will need to reconnect."}
          </p>}
        </fieldset>}
    </form>
    {message && <p className="management-muted" role="status">{message}</p>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
  </ManagementDialog>
}

function ExistingRegistration({ client, callbackUrl, reuseSecret, change }: {
  client: typeof personal
  callbackUrl: string
  reuseSecret: boolean
  change: (client: typeof personal) => void
}) {
  const classic = client.clientType === "oauth_app"
  return <>
    <div>
      <CopyValue label="Authorization callback URL" value={callbackUrl} />
      <a className="integration-doc-link" href={classic ? "https://github.com/settings/developers" : "https://github.com/settings/apps"} target="_blank" rel="noreferrer">
        Open GitHub developer settings <ExternalLink size={12} />
      </a>
    </div>
    <Field label="Client ID">
      <input required autoComplete="off" value={client.clientId} onChange={e => change({ ...client, clientId: e.target.value })} />
    </Field>
    <Field label="Client secret" hint={classic ? "Requests repo and read:org access, including private repositories." : "GitHub enforces both the user's permissions and the app's installation limits."}>
      <input type="password" required={!reuseSecret} autoComplete="new-password" placeholder={reuseSecret ? "Leave blank to keep the saved secret" : ""}
        value={client.clientSecret} onChange={e => change({ ...client, clientSecret: e.target.value })} />
    </Field>
  </>
}
