import React from "react"
import { ArrowRight, Building2, CheckCircle2, ExternalLink, FolderGit2, GitBranch, Github, LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type GitHubRepository, type GitHubStatus } from "../v2-api"
import { EmptyState, ErrorNotice, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import "./github-access.css"

const APP_DOCS = "https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party"

export function GitHubAccess() {
  const [status, setStatus] = React.useState<GitHubStatus | null>(null)
  const [repos, setRepos] = React.useState<GitHubRepository[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const [guide, setGuide] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const requestId = React.useRef(0)
  const refresh = React.useCallback(async () => {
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
    } catch (e) { if (id === requestId.current) { setError(errorMessage(e)); setRepos([]) } }
    finally { if (id === requestId.current) setLoading(false) }
  }, [])
  React.useEffect(() => {
    void refresh()
    const onFocus = () => void refresh()
    window.addEventListener("focus", onFocus)
    return () => { requestId.current++; window.removeEventListener("focus", onFocus) }
  }, [refresh])
  const needsCodeAccess = status?.permissions?.contents === "none"
  const available = status?.installed && !status.suspended && !error && !needsCodeAccess
  const filtered = repos.filter((repo) => `${repo.fullName} ${repo.description}`.toLowerCase().includes(search.toLowerCase()))
  const manageLink = status?.manageUrl ?? status?.installUrl
  return <section className="github-access" aria-label="GitHub repository access">
    <div className="github-access-main"><span className="github-logo"><Github size={26} /></span><div className="github-access-copy">
      <div className="github-access-title"><h2>GitHub repositories</h2>{available && <span className="github-access-status"><CheckCircle2 size={12} /> Connected</span>}</div>
      <p>{available ? <>Your agents can discover and work across {status.organization}’s authorized repositories.</> : "An organization admin grants repository access once. Moyai finds the right repos for each task."}</p>
      <div className="github-access-meta"><ShieldCheck size={13} />{loading ? "Checking repository access…" : error ? "Access could not be checked" : status?.suspended ? "Installation suspended in GitHub" : needsCodeAccess ? "Repository Contents permission required" : available ? `${repos.length} ${repos.length === 1 ? "repository" : "repositories"} available to every session` : status?.configured ? `Awaiting authorization${status.organization ? ` for ${status.organization}` : ""}` : "Organization admin setup required"}</div>
    </div><div className="github-access-actions">
      {error ? <Button variant="outline" disabled={loading} onClick={() => void refresh()}>Retry connection</Button> : available ? <Button variant="outline" onClick={() => setOpen(true)}>View repositories <ArrowRight size={14} /></Button> : !error && status?.configured && status.installUrl ? <Button asChild><a href={status.manageUrl ?? status.installUrl} {...((status.manageUrl ?? status.installUrl).startsWith("/") ? {} : { target: "_blank", rel: "noreferrer" })}>{status.installed ? "Manage access" : "Authorize GitHub"}{!(status.manageUrl ?? status.installUrl).startsWith("/") && <ExternalLink size={13} />}</a></Button> : <Button variant="outline" onClick={() => setGuide(true)}>Set up GitHub</Button>}
      <Button variant="ghost" size="icon" aria-label="Refresh GitHub access" disabled={loading} onClick={() => void refresh()}><RefreshCw size={15} /></Button>
    </div></div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <div className="github-access-footnote"><FolderGit2 size={14} /><span>No repository selection needed when starting a session. Your agent discovers the relevant code from your request.</span>{available && manageLink && <a href={manageLink} target="_blank" rel="noreferrer">Manage access <ExternalLink size={12} /></a>}</div>

    <ManagementDialog wide open={open} onOpenChange={setOpen} title="Repositories available to Moyai" description={`Managed by your ${status?.organization ?? "GitHub"} organization admin. Every session can discover these repositories and clone the ones it needs.`}
      footer={<><span className="github-footer-count">{repos.length} authorized repositories</span>{manageLink && <Button variant="outline" asChild><a href={manageLink} target="_blank" rel="noreferrer">Manage access in GitHub <ExternalLink size={13} /></a></Button>}<Button onClick={() => { setOpen(false); void refresh() }}>Done</Button></>}>
      {status?.permissions && <p className="management-muted">Repository contents: {status.permissions.contents} · Pull requests: {status.permissions.pullRequests}</p>}
      <div className="github-repo-toolbar"><span><Building2 size={16} />{status?.organization}</span><SearchField value={search} onChange={setSearch} placeholder="Search repositories" /></div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="github-repo-list">{filtered.map((repo) => <div className="github-repo" key={repo.id}><FolderGit2 size={19} /><div><a href={repo.htmlUrl} target="_blank" rel="noreferrer">{repo.fullName}<ExternalLink size={11} /></a><p>{repo.description || "No description provided."}</p><span><GitBranch size={12} />{repo.defaultBranch}{repo.archived && " · Archived"}</span></div><span className="github-repo-visibility">{repo.private && <LockKeyhole size={11} />}{repo.private ? "Private" : "Public"}</span></div>)}</div>
      {!filtered.length && <EmptyState icon={FolderGit2} title={search ? "No matching repositories" : "No repositories authorized yet"} description={search ? "Try a different repository name." : "Ask your organization admin to add repositories to the Moyai GitHub App installation, then refresh."} />}
    </ManagementDialog>
    <ManagementDialog open={guide} onOpenChange={setGuide} title="Connect your GitHub organization" description="One admin setup gives your team access to the right code." footer={<><Button variant="outline" asChild><a href={APP_DOCS} target="_blank" rel="noreferrer">GitHub installation guide <ExternalLink size={13} /></a></Button><Button onClick={() => { setGuide(false); void refresh() }}>Check connection</Button></>}>
      <ol className="integration-steps">
        <li><h3>Configure the Moyai GitHub App</h3><p>Your deployment administrator connects a GitHub App to this Moyai workspace and identifies your GitHub organization.</p></li>
        <li><h3>Authorize your repositories</h3><p>An organization admin installs the app in GitHub and chooses all repositories or a selected set. Changes to that selection stay under your admin’s control.</p></li>
        <li><h3>Start working</h3><p>Describe the task in a new session. Moyai discovers the authorized repositories and works in the ones relevant to your request.</p></li>
      </ol>
      {!status?.configured && <details className="management-details"><summary>Deployment administrator details</summary><p className="management-muted">Configure <code>GITHUB_ORGANIZATION</code>, <code>GITHUB_APP_ID</code>, <code>GITHUB_APP_SLUG</code>, and <code>GITHUB_APP_PRIVATE_KEY</code> on the server. The private key belongs in your deployment’s secret store. Then authorize the app in GitHub.</p></details>}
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
