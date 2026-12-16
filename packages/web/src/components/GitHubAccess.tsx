import React from "react"
import { ArrowRight, Building2, CheckCircle2, ExternalLink, FolderGit2, GitBranch, Github, LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type GitHubRepository, type GitHubStatus } from "../v2-api"
import { EmptyState, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import "./github-access.css"

export function GitHubAccess({ result, returnError, onReturnHandled }: { result?: string | null; returnError?: string | null; onReturnHandled?: () => void }) {
  const [status, setStatus] = React.useState<GitHubStatus | null>(null)
  const [repos, setRepos] = React.useState<GitHubRepository[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const [guide, setGuide] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const [organization, setOrganization] = React.useState("")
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
  async function connect() {
    setBusy(true); setActionError("")
    try {
      const { action, manifest } = await api.startGitHubManifest(organization)
      const form = document.createElement("form")
      form.method = "POST"
      form.action = action
      const field = document.createElement("input")
      field.type = "hidden"
      field.name = "manifest"
      field.value = manifest
      form.append(field)
      document.body.append(form)
      form.submit()
    } catch (error) {
      setActionError(errorMessage(error))
      setBusy(false)
    }
  }
  async function disconnect() {
    setBusy(true); setActionError(""); setNotice("")
    try {
      await api.disconnectGitHub()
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
  return <section className="github-access" aria-label="GitHub repository access">
    <div className="github-access-main"><span className="github-logo"><Github size={26} /></span><div className="github-access-copy">
      <div className="github-access-title"><h2>GitHub repositories</h2>{available && <span className="github-access-status"><CheckCircle2 size={12} /> Connected</span>}</div>
      <p>{available && orgs ? <>GitHub access is connected for {orgs}.</> : "Connect GitHub to give your agents access to the repositories you authorize."}</p>
      <div className="github-access-meta"><ShieldCheck size={13} />{loading ? "Checking repository access…" : error ? "Access could not be checked" : status?.suspended ? "Installation suspended in GitHub" : needsCodeAccess ? "Repository Contents permission required" : available && (legacy || status.linkedAccount) ? `${repos.length} ${repos.length === 1 ? "repository" : "repositories"} available` : available ? "Connect your GitHub account to use repositories" : status?.configured ? "Awaiting authorization" : status?.canManage ? "Not connected" : "Ask a Moyai administrator to connect GitHub"}</div>
    </div><div className="github-access-actions">
      {error ? <Button variant="outline" disabled={loading} onClick={() => void refresh(true)}>Retry connection</Button>
        : available && (legacy || status.linkedAccount) ? <Button variant="outline" onClick={() => setOpen(true)}>View repositories <ArrowRight size={14} /></Button>
        : !available && installLink ? <Button asChild><a href={(status?.suspended || needsCodeAccess) && manageLink ? manageLink : installLink}>{status?.suspended || needsCodeAccess ? "Manage access" : "Connect GitHub"} <ExternalLink size={13} /></a></Button>
        : !status?.configured && status?.canManage ? <Button disabled={busy} onClick={() => setGuide(true)}>Connect GitHub</Button> : null}
      <Button variant="ghost" size="icon" aria-label="Refresh GitHub access" disabled={loading} onClick={() => void refresh(true)}><RefreshCw size={15} /></Button>
    </div></div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!guide && actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    {(notice || (result === "installed" && available)) && <div className="github-access-footnote" role="status">{notice || "GitHub organization connected."}</div>}
    <div className="github-access-footnote"><FolderGit2 size={14} /><span>No repository selection needed when starting a session. Your agent discovers the relevant code from your request.</span>{available && manageLink && <a href={manageLink} target="_blank" rel="noreferrer">Manage access <ExternalLink size={12} /></a>}</div>
    {status && (status.linkedAccount || (status.accountLinkAvailable && (available || !status.managedApp))) && <div className="github-access-footnote">
      <Github size={14} /><span role="status">{status.linkedAccount ? `Connected as ${status.linkedAccount}` : "Link your personal account to GitHub."}</span>
      {status.linkedAccount ? <Button variant="outline" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
        : <Button variant="outline" asChild><a href="/api/github/oauth/start">Connect your GitHub account</a></Button>}
    </div>}
    {available && status.managedApp && installLink && <div className="github-access-footnote"><Building2 size={14} /><span>GitHub organizations</span><a href={installLink}>Connect another organization <ExternalLink size={13} /></a></div>}

    <ManagementDialog wide open={open} onOpenChange={setOpen} title="Repositories available to Moyai" description={legacy ? "Your organization administrator manages repository access in GitHub." : "Your sessions can discover the repositories your GitHub account can access."}
      footer={<><span className="github-footer-count">{repos.length} authorized repositories</span>{manageLink && <Button variant="outline" asChild><a href={manageLink} target="_blank" rel="noreferrer">Manage access in GitHub <ExternalLink size={13} /></a></Button>}<Button onClick={() => { setOpen(false); void refresh() }}>Done</Button></>}>
      {legacy && status?.permissions && <p className="management-muted">Repository contents: {status.permissions.contents} · Pull requests: {status.permissions.pullRequests}</p>}
      <div className="github-repo-toolbar"><span><Building2 size={16} />{orgs ?? "GitHub"}</span><SearchField value={search} onChange={setSearch} placeholder="Search repositories" /></div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="github-repo-list">{filtered.map((repo) => <div className="github-repo" key={repo.id}><FolderGit2 size={19} /><div><a href={repo.htmlUrl} target="_blank" rel="noreferrer">{repo.fullName}<ExternalLink size={11} /></a><p>{repo.description || "No description provided."}</p><span><GitBranch size={12} />{repo.defaultBranch}{repo.archived && " · Archived"}</span></div><span className="github-repo-visibility">{repo.private && <LockKeyhole size={11} />}{repo.private ? "Private" : "Public"}</span></div>)}</div>
      {!filtered.length && <EmptyState icon={FolderGit2} title={search ? "No matching repositories" : "No repositories authorized yet"} description={search ? "Try a different repository name." : "Ask your organization admin to add repositories to the Moyai GitHub App installation, then refresh."} />}
    </ManagementDialog>
    <ManagementDialog open={guide} onOpenChange={setGuide} title="Connect GitHub" description="Continue to GitHub to create the Moyai app, then choose the organizations and repositories it can access." footer={<><Button variant="outline" onClick={() => setGuide(false)}>Cancel</Button><Button disabled={busy} onClick={() => void connect()}>Continue to GitHub <ExternalLink size={13} /></Button></>}>
      <Field label="GitHub organization (optional)" hint="Leave blank to register the app under your GitHub account."><input value={organization} onChange={event => setOrganization(event.target.value)} placeholder="Organization name" /></Field>
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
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
      if (mounted) setLabel(`${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"} available`)
    }).catch(() => { if (mounted) setLabel("Check GitHub access") })
    return () => { mounted = false }
  }, [])
  return <button type="button" className="github-session-access" onClick={onManage}><Github size={14} />{label}</button>
}
