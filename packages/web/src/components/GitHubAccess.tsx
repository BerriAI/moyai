import React from "react"
import { ArrowRight, Building2, CheckCircle2, ExternalLink, FolderGit2, GitBranch, Github, LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type GitHubRepository, type GitHubStatus } from "../v2-api"
import { EmptyState, ErrorNotice, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import { GitHubSettingsDialog } from "./GitHubSettingsDialog"
import "./github-access.css"

export function GitHubAccess() {
  const [result] = React.useState(() => new URLSearchParams(location.search).get("github"))
  const [status, setStatus] = React.useState<GitHubStatus | null>(null)
  const [repos, setRepos] = React.useState<GitHubRepository[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const [configure, setConfigure] = React.useState(false)
  const [admin, setAdmin] = React.useState(false)
  const [notice, setNotice] = React.useState(result === "tested" ? "GitHub verified the client. Return to the settings tab to save." : "")
  const [failed, setFailed] = React.useState(result === "failed")
  const [search, setSearch] = React.useState("")
  const requestId = React.useRef(0)
  const refresh = React.useCallback(async () => {
    const id = ++requestId.current
    setLoading(true); setError("")
    try {
      const next = await api.githubStatus()
      if (id !== requestId.current) return
      setStatus(next)
      setAdmin(Boolean(next.canConfigure))
      if (next.installed && !next.suspended) {
        const result = await api.githubRepositories()
        if (id === requestId.current) setRepos(result.repositories)
      } else { setRepos([]) }
    } catch (e) {
      // Keep credential rotation available even if GitHub rejects the old key.
      const canConfigure = await api.githubSettings().then(() => true, () => false)
      if (id === requestId.current) {
        setAdmin(canConfigure)
        setError(errorMessage(e))
        setRepos([])
      }
    }
    finally { if (id === requestId.current) setLoading(false) }
  }, [])
  React.useEffect(() => {
    if (result) {
      const url = new URL(location.href)
      url.searchParams.delete("github")
      history.replaceState(null, "", url)
    }
    void refresh()
    const onFocus = () => void refresh()
    window.addEventListener("focus", onFocus)
    return () => { requestId.current++; window.removeEventListener("focus", onFocus) }
  }, [refresh, result])
  const needsCodeAccess = status?.permissions?.contents === "none"
  const available = status?.installed && !status.suspended && !error && !needsCodeAccess
  const filtered = repos.filter((repo) => `${repo.fullName} ${repo.description}`.toLowerCase().includes(search.toLowerCase()))
  const personal = status?.mode === "oauth"
  const manageLink = status?.manageUrl ?? status?.installUrl
  const count = `${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`
  let detail = "Ask an administrator to configure GitHub access."
  if (admin) detail = "Choose how agents authenticate with GitHub."
  if (personal) detail = status.installed ? `Connected as ${status.organization}` : "Connect your account to let agents use your GitHub permissions."
  if (status?.mode === "app") detail = `Everyone shares the repositories approved by ${status.organization} in GitHub.`
  let meta = status?.configured ? "Awaiting authorization" : "Setup required"
  if (available) meta = `${count} available`
  if (needsCodeAccess) meta = "Repository Contents permission required"
  if (status?.suspended) meta = "Installation suspended in GitHub"
  if (error) meta = "Access could not be checked"
  if (loading) meta = "Checking repository access…"

  async function disconnect() {
    setLoading(true)
    try {
      await api.disconnectGitHub()
      setNotice("")
      await refresh()
    } catch (e) { setError(errorMessage(e)); setLoading(false) }
  }

  return <section className="github-access" aria-label="GitHub repository access">
    <div className="github-access-main">
      <span className="github-logo"><Github size={26} /></span>
      <div className="github-access-copy">
        <div className="github-access-title"><h2>GitHub repositories</h2>{available && <span className="github-access-status"><CheckCircle2 size={12} /> Connected</span>}</div>
        <p>{detail}</p>
        <div className="github-access-meta"><ShieldCheck size={13} />{meta}</div>
      </div>
      <div className="github-access-actions">
        {available && <Button variant="outline" onClick={() => setOpen(true)}>View repositories <ArrowRight size={14} /></Button>}
        {personal && status.installed && <Button variant="ghost" disabled={loading} onClick={() => void disconnect()}>Disconnect</Button>}
        {personal && (!status.installed || error) && <Button asChild><a href="/api/github/oauth/start">Connect GitHub</a></Button>}
        {!personal && manageLink && !available && <Button asChild><a href={manageLink} target="_blank" rel="noreferrer">{status?.installed ? "Manage access" : "Install GitHub App"}<ExternalLink size={13} /></a></Button>}
        {admin && <Button variant={status?.configured ? "outline" : "default"} onClick={() => setConfigure(true)}>Configure GitHub</Button>}
        <Button variant="ghost" size="icon" aria-label="Refresh GitHub access" disabled={loading} onClick={() => void refresh()}><RefreshCw size={15} /></Button>
      </div>
    </div>
    {notice && <div className="github-access-footnote" role="status">{notice}</div>}
    {failed && <ErrorNotice>GitHub authorization failed or was cancelled. Check the credentials and callback URL, then try again.</ErrorNotice>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {configure && <GitHubSettingsDialog close={() => setConfigure(false)} saved={() => {
      setConfigure(false)
      setFailed(false)
      setNotice("GitHub settings saved.")
      void refresh()
    }} />}
    <ManagementDialog wide open={open} onOpenChange={setOpen} title="Repositories available to Moyai" description={personal ? `Repositories available through ${status.organization}’s GitHub account.` : `Repositories approved for everyone by ${status?.organization}.`}
      footer={<><span className="github-footer-count">{repos.length} authorized repositories</span>{manageLink && <Button variant="outline" asChild><a href={manageLink} target="_blank" rel="noreferrer">Manage access in GitHub <ExternalLink size={13} /></a></Button>}<Button onClick={() => { setOpen(false); void refresh() }}>Done</Button></>}>
      {status?.permissions && <p className="management-muted">Repository contents: {status.permissions.contents} · Pull requests: {status.permissions.pullRequests}</p>}
      <div className="github-repo-toolbar"><span><Building2 size={16} />{status?.organization}</span><SearchField value={search} onChange={setSearch} placeholder="Search repositories" /></div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="github-repo-list">{filtered.map((repo) => <div className="github-repo" key={repo.id}><FolderGit2 size={19} /><div><a href={repo.htmlUrl} target="_blank" rel="noreferrer">{repo.fullName}<ExternalLink size={11} /></a><p>{repo.description || "No description provided."}</p><span><GitBranch size={12} />{repo.defaultBranch}{repo.archived && " · Archived"}</span></div><span className="github-repo-visibility">{repo.private && <LockKeyhole size={11} />}{repo.private ? "Private" : "Public"}</span></div>)}</div>
      {!filtered.length && <EmptyState icon={FolderGit2} title={search ? "No matching repositories" : "No repositories authorized yet"} description={search ? "Try a different repository name." : "Check the permissions granted in GitHub, then refresh."} />}
    </ManagementDialog>
  </section>
}

export function GitHubSessionAccess({ onManage }: { onManage: () => void }) {
  const [label, setLabel] = React.useState("GitHub repositories")
  React.useEffect(() => {
    let mounted = true
    void api.githubStatus().then(async (status) => {
      if (!mounted) return
      if (status.permissions?.contents === "none") { setLabel("GitHub code access needed"); return }
      if (!status.installed || status.suspended) { setLabel(status.suspended ? "GitHub access suspended" : "Connect GitHub"); return }
      const { repositories } = await api.githubRepositories()
      if (mounted) setLabel(`${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"} available`)
    }).catch(() => { if (mounted) setLabel("Check GitHub access") })
    return () => { mounted = false }
  }, [])
  return <button type="button" className="github-session-access" onClick={onManage}><Github size={14} />{label}</button>
}
