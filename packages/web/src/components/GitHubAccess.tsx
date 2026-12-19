import React from "react"
import { ExternalLink, FolderGit2, GitBranch, Github, LockKeyhole, RefreshCw, Webhook } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type GitHubRepository, type GitHubStatus } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import "./github-access.css"

export function GitHubAccess({ admin, result, returnError, onReturnHandled }: { admin: boolean; result?: string | null; returnError?: string | null; onReturnHandled?: () => void }) {
  const [status, setStatus] = React.useState<GitHubStatus | null>(null)
  const [repos, setRepos] = React.useState<GitHubRepository[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const [configuring, setConfiguring] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [actionError, setActionError] = React.useState(returnError ?? "")
  const [notice, setNotice] = React.useState("")
  const requestId = React.useRef(0)
  const refresh = React.useCallback(async (clearActionError = false) => {
    const id = ++requestId.current
    setLoading(true); setError("")
    try {
      const next = await api.githubStatus()
      if (id !== requestId.current) return
      setStatus(next)
      if (next.installed && !next.suspended) {
        const result = await api.githubRepositories()
        if (id === requestId.current) setRepos(result.repositories)
      } else { setRepos([]) }
      if (clearActionError && id === requestId.current) setActionError("")
    } catch (e) { if (id === requestId.current) { setError(errorMessage(e)); setRepos([]) } }
    finally { if (id === requestId.current) setLoading(false) }
  }, [])
  React.useEffect(() => {
    if (!returnError) return
    setActionError(returnError)
    onReturnHandled?.()
  }, [onReturnHandled, returnError])
  React.useEffect(() => {
    void refresh()
    const onFocus = () => void refresh()
    window.addEventListener("focus", onFocus)
    return () => { requestId.current++; window.removeEventListener("focus", onFocus) }
  }, [refresh])
  async function saveApp(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setBusy(true); setActionError(""); setNotice("")
    try {
      await api.saveGitHubApp({
        clientId: String(fields.get("clientId")),
        clientSecret: String(fields.get("clientSecret")),
        privateKey: String(fields.get("privateKey")),
      })
      setConfiguring(false)
      setNotice("GitHub App credentials saved.")
      await refresh()
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }
  function configure(open: boolean) {
    if (busy) return
    setActionError("")
    setConfiguring(open)
  }
  async function disconnect() {
    setBusy(true); setActionError(""); setNotice("")
    try {
      await api.disconnectGitHub()
      setConfirm(false)
      setOpen(false)
      await refresh()
      setNotice("Your GitHub account was disconnected.")
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }
  const needsCodeAccess = status?.permissions?.contents === "none"
  const available = status?.installed && !status.suspended && !error && !needsCodeAccess
  const orgs = status?.organizations?.join(", ") || status?.organization
  const installLink = status?.installUrl
  const legacy = Boolean(status?.permissions && !status.managedApp)
  const filtered = repos.filter((repo) => `${repo.fullName} ${repo.description}`.toLowerCase().includes(search.toLowerCase()))
  const manageLink = status?.manageUrl
  const canLink = status?.accountLinkAvailable && (available || !status.managedApp)
  const description = loading ? "Checking access…" : error ? "Couldn’t check repository access."
    : status?.suspended ? "Installation suspended in GitHub."
    : needsCodeAccess ? "Requires repository Contents permission."
    : available ? [status.linkedAccount ? `@${status.linkedAccount}` : "Commit GitHub App", orgs,
        `${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`].filter(Boolean).join(" · ")
    : admin && !status?.configured ? "Connect an existing GitHub App to choose repositories."
    : installLink ? "Choose the repositories Commit can access."
    : status?.configured ? "Awaiting authorization." : "Ask an admin to connect GitHub."

  return <section aria-label="GitHub repository access">
    <div className="management-row integration-access">
      <Github size={21} />
      <div className="management-row-copy"><h2>Repository access</h2><p>{description}</p></div>
      <div className="management-actions">
        {error ? <Button variant="outline" disabled={loading} onClick={() => void refresh(true)}>Retry</Button>
          : available ? <Button variant="outline" onClick={() => { setOpen(true); setSearch("") }}>View repositories</Button>
          : !available && installLink ? <Button variant="outline" asChild>
              <a href={(status?.suspended || needsCodeAccess) && manageLink ? manageLink : installLink}>
                {status?.suspended || needsCodeAccess ? "Manage access" : "Connect GitHub"} <ExternalLink />
              </a></Button>
          : admin && status && !status.configured && <Button variant="outline" disabled={busy} onClick={() => configure(true)}>Configure existing GitHub App</Button>}
        {canLink && !status?.linkedAccount && <Button variant="outline" asChild>
          <a href="/api/github/oauth/start">Link account</a>
        </Button>}
        {!available && status?.linkedAccount && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
      </div>
    </div>
    {admin && (status?.managedApp || (error && !status)) && <div className="management-row integration-access">
      <div className="management-row-copy"><h2>GitHub App</h2></div>
      <Button variant="outline" disabled={busy} onClick={() => configure(true)}>Update credentials</Button>
    </div>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!configuring && !confirm && actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    {(notice || (result === "installed" && available)) &&
      <p className="management-status active" role="status">{notice || "GitHub organization connected."}</p>}
    {admin && <GitHubWebhookSettings />}
    {admin && <IssueSubscriptions />}

    <ManagementDialog wide open={open} onOpenChange={setOpen} title="GitHub repositories" description={orgs || undefined}
      footer={<>
        {status?.linkedAccount && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
        {available && status?.managedApp && installLink &&
          <Button variant="ghost" asChild><a href={installLink}>Add organization <ExternalLink /></a></Button>}
        {manageLink && <Button variant="outline" asChild>
          <a href={manageLink} target="_blank" rel="noreferrer">Manage access <ExternalLink /></a></Button>}
        <Button onClick={() => { setOpen(false); void refresh() }}>Done</Button>
      </>}>
      {legacy && status?.permissions && <p className="management-muted">
        Contents · {status.permissions.contents} · Pull requests · {status.permissions.pullRequests}</p>}
      <div className="management-toolbar">
        <SearchField value={search} onChange={setSearch} placeholder="Search repositories" />
        <Button variant="ghost" size="icon" aria-label="Refresh GitHub access" disabled={loading}
          onClick={() => void refresh(true)}><RefreshCw className={loading ? "spinning" : undefined} /></Button>
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="github-repo-list">{filtered.map(repo => <div className="management-row" key={repo.id}>
        <FolderGit2 size={18} />
        <div className="management-row-copy">
          <a href={repo.htmlUrl} target="_blank" rel="noreferrer">{repo.fullName}<ExternalLink size={12} /></a>
          {repo.description && <p>{repo.description}</p>}
          <small><GitBranch size={13} />{repo.defaultBranch}{repo.archived && " · Archived"}</small>
        </div>
        <span className="management-status">{repo.private && <LockKeyhole size={13} />}{repo.private ? "Private" : "Public"}</span>
      </div>)}</div>
      {!filtered.length && !error && !loading && <EmptyState icon={FolderGit2}
        title={search ? "No matching repositories" : "No repositories authorized"}
        description={search ? "Try another name." : "Ask your organization admin to grant access in GitHub."} />}
    </ManagementDialog>
    <ManagementDialog open={confirm} onOpenChange={value => { if (!busy) setConfirm(value) }} title="Disconnect GitHub?"
      description={`Commit will lose access through @${status?.linkedAccount}.`}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void disconnect()}>{busy ? "Disconnecting…" : "Disconnect"}</Button></>}>
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    </ManagementDialog>
    <ManagementDialog open={configuring} onOpenChange={configure} title="Configure existing GitHub App"
      description="Commit encrypts the credentials you save."
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => configure(false)}>Cancel</Button>
        <Button type="submit" form="github-app-credentials" disabled={busy}>{busy ? "Saving…" : "Save credentials"}</Button>
      </>}>
      <form className="management-form" id="github-app-credentials" onSubmit={saveApp}>
        <p>Set these URLs in your GitHub App. Leave OAuth during installation unchecked.</p>
        <CopyValue label="Callback URL" value={`${window.location.origin}/api/github/oauth/callback`} />
        <CopyValue label="Setup URL" value={`${window.location.origin}/api/github/install/callback`} />
        <Field label="Client ID"><input name="clientId" required maxLength={128} autoComplete="off" spellCheck={false} /></Field>
        <Field label="Client secret"><input name="clientSecret" type="password" required maxLength={256} autoComplete="new-password" /></Field>
        <Field label="Private key" hint="Paste the contents of the PEM file from your GitHub App."><textarea name="privateKey" required maxLength={16_384} autoComplete="off" spellCheck={false} /></Field>
        {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
      </form>
    </ManagementDialog>
  </section>
}

function IssueSubscriptions() {
  const [open, setOpen] = React.useState(false)
  const [repos, setRepos] = React.useState<Awaited<ReturnType<typeof api.githubIssueSubscriptions>>["repositories"]>([])
  const [search, setSearch] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  async function show() {
    setOpen(true)
    setSearch("")
    setError("")
    setRepos([])
    setBusy(true)
    try { setRepos((await api.githubIssueSubscriptions()).repositories) }
    catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  async function toggle(id: string, subscribed: boolean) {
    setBusy(true)
    setError("")
    setRepos(repos.map(repo => repo.id === id ? { ...repo, subscribed } : repo))
    try {
      await api.setGitHubIssueSubscription(id, subscribed)
    } catch (e) {
      setRepos(repos)
      setError(errorMessage(e))
    } finally { setBusy(false) }
  }

  const matches = repos.filter(repo => repo.name.toLowerCase().includes(search.trim().toLowerCase()))
  return <>
    <div className="management-row integration-access">
      <FolderGit2 size={21} aria-hidden />
      <div className="management-row-copy">
        <h2>Issue subscriptions</h2>
        <p>Choose which repositories can trigger bots when issues change.</p>
      </div>
      <Button variant="outline" disabled={busy} onClick={() => void show()}>Manage subscriptions</Button>
    </div>
    <ManagementDialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }} title="Issue subscriptions"
      description="Enable Issues read access and the Issues event in your GitHub App. Changes save immediately.">
      <SearchField value={search} onChange={setSearch} placeholder="Search repositories" />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {matches.map(repo => <label key={repo.id} className="management-row">
        <input type="checkbox" checked={repo.subscribed} disabled={busy}
          onChange={event => void toggle(repo.id, event.target.checked)} />
        <span className="management-row-copy">{repo.name}</span>
      </label>)}
      {!matches.length && !error && <p role="status">{busy ? "Loading repositories…" :
        search ? "No matching repositories." : "No authorized repositories with Issues access."}</p>}
    </ManagementDialog>
  </>
}

const githubWebhookEvents = ["Issue comment", "Pull request", "Pull request review", "Pull request review comment", "Check suite", "Check run"]

function GitHubWebhookSettings() {
  const [settings, setSettings] = React.useState<Awaited<ReturnType<typeof api.githubWebhookSettings>> | null>(null)
  const [dialog, setDialog] = React.useState<"edit" | "clear" | null>(null)
  const [generatedSecret, setGeneratedSecret] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const refresh = React.useCallback(async () => {
    setError("")
    try { setSettings(await api.githubWebhookSettings()) }
    catch (e) { setError(errorMessage(e)) }
  }, [])
  React.useEffect(() => { void refresh() }, [refresh])

  function show(next: typeof dialog) {
    if (busy) return
    setError("")
    setGeneratedSecret(null)
    setDialog(next)
  }

  async function generate() {
    setBusy(true); setError("")
    try {
      const { configured, url, secret } = await api.generateGitHubWebhookSecret()
      setSettings({ configured, url })
      setGeneratedSecret(secret)
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  async function save(secret: string | null) {
    setBusy(true); setError("")
    try {
      setSettings(await api.saveGitHubWebhookSecret(secret))
      setDialog(null)
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  return <section className="github-webhook" aria-label="GitHub webhooks">
    <div className="management-row integration-access">
      <Webhook size={21} aria-hidden />
      <div className="management-row-copy">
        <h2>GitHub webhooks</h2>
        <p>Let GitHub send pull request and CI activity to Moyai.</p>
        <span role="status" className={`management-status${settings?.configured ? " active" : ""}`}>
          {settings ? (settings.configured ? "Signing secret configured" : "Signing secret not configured")
            : error ? "Status unavailable" : "Checking signing secret…"}
        </span>
      </div>
      {settings ? <Button variant="outline" onClick={() => show("edit")}>{settings.configured ? "Manage webhook" : "Set up webhook"}</Button>
        : error && <Button variant="outline" onClick={() => void refresh()}>Retry</Button>}
    </div>
    {!dialog && error && <ErrorNotice>{error}</ErrorNotice>}
    {settings && <ManagementDialog open={dialog === "edit"} onOpenChange={open => { if (!open) show(null) }}
      title="GitHub webhook" description="Use the same signing secret in Moyai and your GitHub App."
      footer={generatedSecret ? <Button onClick={() => show(null)}>Done</Button> : <>
        {settings.configured && <Button variant="ghost" disabled={busy} onClick={() => show("clear")}>Clear secret…</Button>}
        <Button variant="outline" disabled={busy} onClick={() => show(null)}>Cancel</Button>
      </>}>
      <div className="management-form">
        <CopyValue label="Webhook URL" value={settings.url} />
        <div className="github-webhook-events">
          <h3>GitHub App events</h3>
          <p>Send JSON deliveries and subscribe to these events in your GitHub App settings.</p>
          <ul>{githubWebhookEvents.map(event => <li key={event}>{event}</li>)}</ul>
        </div>
        {generatedSecret ? <div className="github-webhook-signing" role="status">
          <h3>Copy your new secret</h3>
          <p>Paste it into the Secret field in your GitHub App's webhook settings. You won't be able to see it again after closing this dialog.</p>
          <CopyValue label="Generated signing secret" value={generatedSecret} />
        </div> : <>
          <div className="github-webhook-signing">
            <h3>Signing secret</h3>
            <p>{settings.configured
              ? "Rotating replaces the current secret immediately. Update your GitHub App to resume deliveries."
              : "Generate a secret in Moyai, then copy it into your GitHub App."}</p>
            <Button disabled={busy} onClick={() => void generate()}>{settings.configured ? "Rotate secret" : "Generate secret"}</Button>
          </div>
          <details className="github-webhook-manual">
            <summary>Use an existing secret</summary>
            <form className="management-form" onSubmit={event => {
              event.preventDefault()
              void save(String(new FormData(event.currentTarget).get("secret")))
            }}>
              <Field label="Signing secret" hint="Moyai encrypts the secret and won't display it after saving.">
                <input name="secret" type="password" required maxLength={1024} autoComplete="new-password" />
              </Field>
              <Button type="submit" variant="outline" disabled={busy}>Save secret</Button>
            </form>
          </details>
        </>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </div>
    </ManagementDialog>}
    <ManagementDialog open={dialog === "clear"} onOpenChange={open => { if (!open) show(null) }} title="Clear GitHub webhook secret?"
      description="GitHub watches will be unavailable until you save a new secret."
      footer={<>
        <Button variant="outline" disabled={busy} onClick={() => show("edit")}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void save(null)}>{busy ? "Clearing…" : "Clear secret"}</Button>
      </>}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>
  </section>
}

export function GitHubSessionAccess({ onManage }: { onManage: () => void }) {
  const [label, setLabel] = React.useState("GitHub repositories")
  React.useEffect(() => {
    let mounted = true
    void api.githubStatus().then(async (status) => {
      if (!mounted) return
      if (!status.installed || status.suspended) { setLabel(status.suspended ? "GitHub access suspended" : "Connect GitHub"); return }
      if (status.permissions?.contents === "none") { setLabel("GitHub code access needed"); return }
      const { repositories } = await api.githubRepositories()
      if (mounted) setLabel(`${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`)
    }).catch(() => { if (mounted) setLabel("Check GitHub access") })
    return () => { mounted = false }
  }, [])
  return <button type="button" className="github-session-access" onClick={onManage}><Github size={16} />{label}</button>
}
