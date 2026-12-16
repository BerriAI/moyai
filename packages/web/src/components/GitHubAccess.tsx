import React from "react"
import { ExternalLink, FolderGit2, GitBranch, Github, LockKeyhole, RefreshCw } from "lucide-react"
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
    if (returnError) onReturnHandled?.()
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
  const linked = available && (legacy || status.linkedAccount)
  const canLink = status?.accountLinkAvailable && (available || !status.managedApp)
  const description = loading ? "Checking access…" : error ? "Couldn’t check repository access."
    : status?.suspended ? "Installation suspended in GitHub."
    : needsCodeAccess ? "Requires repository Contents permission."
    : linked ? [status.linkedAccount && `@${status.linkedAccount}`, orgs,
        `${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`].filter(Boolean).join(" · ")
    : available ? "Link your GitHub account to access repositories."
    : admin && !status?.configured ? "Connect an existing GitHub App to choose repositories."
    : installLink ? "Choose the repositories Moyai can access."
    : status?.configured ? "Awaiting authorization." : "Ask an admin to connect GitHub."

  return <section aria-label="GitHub repository access">
    <div className="management-row integration-access">
      <Github size={21} />
      <div className="management-row-copy"><h2>Repository access</h2><p>{description}</p></div>
      <div className="management-actions">
        {error ? <Button variant="outline" disabled={loading} onClick={() => void refresh(true)}>Retry</Button>
          : linked ? <Button variant="outline" onClick={() => { setOpen(true); setSearch("") }}>View repositories</Button>
          : !available && installLink ? <Button variant="outline" asChild>
              <a href={(status?.suspended || needsCodeAccess) && manageLink ? manageLink : installLink}>
                {status?.suspended || needsCodeAccess ? "Manage access" : "Connect GitHub"} <ExternalLink />
              </a></Button>
          : admin && status && !status.configured && <Button variant="outline" disabled={busy} onClick={() => configure(true)}>Configure existing GitHub App</Button>}
        {canLink && !status?.linkedAccount && <Button variant="outline" asChild>
          <a href="/api/github/oauth/start">Link account</a>
        </Button>}
        {!linked && status?.linkedAccount && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
        {available && !linked && status?.managedApp && installLink &&
          <Button variant="ghost" asChild><a href={installLink}>Add organization <ExternalLink /></a></Button>}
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
      description={`Moyai will lose access through @${status?.linkedAccount}.`}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void disconnect()}>{busy ? "Disconnecting…" : "Disconnect"}</Button></>}>
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    </ManagementDialog>
    <ManagementDialog open={configuring} onOpenChange={configure} title="Configure existing GitHub App"
      description="Moyai encrypts the credentials you save."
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

export function GitHubSessionAccess({ onManage }: { onManage: () => void }) {
  const [label, setLabel] = React.useState("GitHub repositories")
  React.useEffect(() => {
    let mounted = true
    void api.githubStatus().then(async (status) => {
      if (!mounted) return
      if (!status.installed || status.suspended) { setLabel(status.suspended ? "GitHub access suspended" : "Connect GitHub"); return }
      if (status.permissions?.contents === "none") { setLabel("GitHub code access needed"); return }
      if (status.managedApp && !status.linkedAccount) { setLabel("Connect your GitHub account"); return }
      const { repositories } = await api.githubRepositories()
      if (mounted) setLabel(`${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`)
    }).catch(() => { if (mounted) setLabel("Check GitHub access") })
    return () => { mounted = false }
  }, [])
  return <button type="button" className="github-session-access" onClick={onManage}><Github size={16} />{label}</button>
}
