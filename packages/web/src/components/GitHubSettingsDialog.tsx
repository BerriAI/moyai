import React from "react"
import { Check, Copy, ExternalLink } from "lucide-react"
import type { GitHubSettings, GitHubSettingsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"

const personal: Extract<GitHubSettings, { mode: "oauth" }> = { mode: "oauth", clientType: "oauth_app", clientId: "", clientSecret: "", githubMcp: true }
const shared: GitHubSettings = { mode: "app", organization: "", appId: "", appSlug: "", privateKey: "" }

export function GitHubSettingsDialog({ close, saved }: { close: () => void; saved: () => void }) {
  const [view, setView] = React.useState<GitHubSettingsView>()
  const [draft, setDraft] = React.useState<GitHubSettings>(personal)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [message, setMessage] = React.useState("")
  const [copied, setCopied] = React.useState(false)
  React.useEffect(() => {
    void api.githubSettings().then(result => {
      setView(result)
      setDraft(result.settings.mode === "disabled" ? personal : result.settings)
    }).catch(e => setError(errorMessage(e)))
  }, [])

  const locked = !view || view.locked || Boolean(view.setupError)
  function change(next: GitHubSettings) {
    setMessage("")
    setError("")
    setDraft(next)
  }
  async function submit(test: boolean) {
    if (!view || locked || busy) return
    setError("")
    setMessage("")
    setBusy(true)
    let popup: Window | null = null
    try {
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
      {view?.settings.mode !== "disabled" && !locked && draft.mode !== "disabled" && <Button variant="ghost" disabled={busy} className="github-disable" onClick={() => change({ mode: "disabled" })}>Disable</Button>}
      <Button variant="outline" disabled={busy} onClick={close}>{locked ? "Close" : "Cancel"}</Button>
      {!locked && draft.mode !== "disabled" && <Button variant="outline" form="github-settings" type="submit" value="test" disabled={busy}>Test connection</Button>}
      {!locked && <Button form="github-settings" type="submit" value="save" disabled={busy}>{draft.mode === "disabled" ? "Disable GitHub" : "Save"}</Button>}
    </>}>
    {!view && !error && <p role="status">Loading GitHub settings…</p>}
    {view && <form id="github-settings" className="github-settings" onSubmit={event => {
      event.preventDefault()
      const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
      void submit(submitter?.value === "test")
    }}>
      {view.locked && <p className="management-muted">Your deployment manages GitHub through MOYAI_GITHUB_AUTH_MODE.</p>}
      {view.setupError && !view.locked && <ErrorNotice>{view.setupError}</ErrorNotice>}
      {!view.persistent && !locked && <ErrorNotice>In-memory mode keeps settings and connections only until restart. Configure DATABASE_URL for persistent storage.</ErrorNotice>}
      {draft.mode === "disabled" ? <p>Disable GitHub for everyone on the next agent turn? Users will need to reconnect if you enable OAuth again.</p> :
        <fieldset disabled={locked || busy}>
          <div className="github-options">
            <label><input type="radio" name="mode" checked={draft.mode === "oauth"} onChange={() => change(view.settings.mode === "oauth" ? view.settings : personal)} />
              <span>Per-user OAuth <small>Each user connects their GitHub account and works with their own permissions.</small></span></label>
            <label><input type="radio" name="mode" checked={draft.mode === "app"} onChange={() => change(view.settings.mode === "app" ? view.settings : shared)} />
              <span>Shared GitHub App <small>Everyone can access the repositories granted to the installation.</small></span></label>
          </div>
          {draft.mode === "oauth" ? <>
            <Field label="GitHub registration">
              <select value={draft.clientType} onChange={e => change({ ...personal, clientType: e.target.value === "github_app" ? "github_app" : "oauth_app" })}>
                <option value="oauth_app">OAuth App</option>
                <option value="github_app">GitHub App with user authorization</option>
              </select>
            </Field>
            <div className="github-callback">
              <span>Authorization callback URL</span>
              <div><code>{view.callbackUrl}</code><Button type="button" variant="ghost" size="icon" aria-label="Copy callback URL" onClick={async () => {
                try { await navigator.clipboard.writeText(view.callbackUrl); setCopied(true) }
                catch { setError("Select the callback URL and copy it manually.") }
              }}>{copied ? <Check size={15} /> : <Copy size={15} />}</Button></div>
              <a href={draft.clientType === "oauth_app" ? "https://github.com/settings/developers" : "https://github.com/settings/apps"} target="_blank" rel="noreferrer">Open GitHub developer settings <ExternalLink size={12} /></a>
            </div>
            <Field label="Client ID"><input required autoComplete="off" value={draft.clientId} onChange={e => change({ ...draft, clientId: e.target.value })} /></Field>
            <Field label="Client secret" hint={draft.clientType === "oauth_app" ? "Requests repo and read:org access, including private repositories." : "GitHub enforces both the user's permissions and the app's installation limits."}>
              <input type="password" required autoComplete="new-password" placeholder={view.settings.mode === "oauth" ? "Enter a secret to update" : ""} value={draft.clientSecret} onChange={e => change({ ...draft, clientSecret: e.target.value })} />
            </Field>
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
          {!locked && view.settings.mode === "oauth" && <p className="management-muted">Saving replaces the current configuration. Users will need to reconnect.</p>}
        </fieldset>}
    </form>}
    {message && <p className="management-muted" role="status">{message}</p>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
  </ManagementDialog>
}
