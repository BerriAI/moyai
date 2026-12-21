import React from "react"
import { ExternalLink, FolderGit2, GitBranch, Gitlab, LockKeyhole, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type GitHubRepository, type GitLabStatus } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import "./github-access.css"

const gitlabWebhookEvents = ["Merge request events", "Comments", "Pipeline events", "Job events"]

/** GitLab account linking. GitLab itself is configured by environment (GITLAB_URL, GITLAB_CLIENT_ID, ...). */
export function GitLabAccess({ admin, result, returnError, onReturnHandled }: {
  admin: boolean; result?: string | null; returnError?: string | null; onReturnHandled?: () => void
}) {
  const [status, setStatus] = React.useState<GitLabStatus | null>(null)
  const [repos, setRepos] = React.useState<GitHubRepository[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [actionError, setActionError] = React.useState(returnError ?? "")
  const [open, setOpen] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const requestId = React.useRef(0)
  const refresh = React.useCallback(async () => {
    const id = ++requestId.current
    setLoading(true); setError("")
    try {
      const next = await api.gitlabStatus()
      if (id !== requestId.current) return
      setStatus(next)
      if (next.configured && (next.connected || next.bot)) {
        const catalog = await api.gitlabRepositories()
        if (id === requestId.current) setRepos(catalog.repositories)
      } else setRepos([])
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
    return () => { requestId.current++ }
  }, [refresh])

  async function disconnect() {
    setBusy(true); setActionError("")
    try {
      await api.disconnectGitLab()
      setConfirm(false)
      await refresh()
    } catch (e) { setActionError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  const configured = status?.configured === true
  const host = configured ? status.host : ""
  const description = loading && !status ? "Checking GitLab access…"
    : !configured ? "GitLab is not configured on this deployment. An admin can set GITLAB_URL, GITLAB_CLIENT_ID and GITLAB_CLIENT_SECRET."
    : status.connected ? `Linked as @${status.username} on ${host}. Commit pushes and opens merge requests as you.`
    : status.oauth ? `Link your ${host} account so Commit can clone, push and open merge requests as you.`
    : `Commit uses the deployment's GitLab bot on ${host}. Account linking is not configured.`
  const query = search.trim().toLowerCase()
  const filtered = query ? repos.filter(repo => repo.fullName.toLowerCase().includes(query)) : repos

  return <section aria-label="GitLab repository access">
    <div className="management-row integration-access">
      <Gitlab size={21} />
      <div className="management-row-copy"><h2>Repository access</h2><p>{description}</p></div>
      <div className="management-actions">
        {error ? <Button variant="outline" disabled={loading} onClick={() => void refresh()}>Retry</Button>
          : configured && (status.connected || status.bot) && <Button variant="outline" onClick={() => { setOpen(true); setSearch("") }}>View projects</Button>}
        {configured && status.oauth && !status.connected && <Button variant="outline" asChild>
          <a href="/api/gitlab/oauth/start">Link account</a>
        </Button>}
        {configured && status.connected && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
      </div>
    </div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!confirm && actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    {result === "connected" && configured && status.connected &&
      <p className="management-status active" role="status">GitLab account linked.</p>}
    {admin && configured && <div className="management-row integration-access">
      <div className="management-row-copy">
        <h2>Webhook</h2>
        <p>{status.webhook
          ? `Add this URL as a project or group webhook with GITLAB_WEBHOOK_SECRET as the secret token. Events: ${gitlabWebhookEvents.join(", ")}.`
          : "Set GITLAB_WEBHOOK_SECRET so merge request comments and pipelines can wake sessions."}</p>
        <CopyValue label="Webhook URL" value={`${window.location.origin}/hooks/gitlab`} />
        {status.oauth && <CopyValue label="OAuth redirect URI" value={`${window.location.origin}/api/gitlab/oauth/callback`} />}
      </div>
    </div>}

    <ManagementDialog wide open={open} onOpenChange={setOpen} title="GitLab projects" description={host || undefined}
      footer={<Button onClick={() => { setOpen(false); void refresh() }}>Done</Button>}>
      <div className="management-toolbar">
        <SearchField value={search} onChange={setSearch} placeholder="Search projects" />
        <Button variant="ghost" size="icon" aria-label="Refresh GitLab access" disabled={loading}
          onClick={() => void refresh()}><RefreshCw className={loading ? "spinning" : undefined} /></Button>
      </div>
      <div className="github-repo-list">{filtered.map(repo => <div className="management-row" key={repo.id}>
        <FolderGit2 size={18} />
        <div className="management-row-copy">
          <a href={repo.htmlUrl} target="_blank" rel="noreferrer">{repo.fullName}<ExternalLink size={12} /></a>
          {repo.description && <p>{repo.description}</p>}
          <small><GitBranch size={13} />{repo.defaultBranch}</small>
        </div>
        <span className="management-status">{repo.private && <LockKeyhole size={13} />}{repo.private ? "Private" : "Public"}</span>
      </div>)}</div>
      {!filtered.length && !loading && <EmptyState icon={FolderGit2}
        title={search ? "No matching projects" : "No projects with Developer access"}
        description={search ? "Try another name." : "Commit lists projects where you have the Developer role or higher."} />}
    </ManagementDialog>
    <ManagementDialog open={confirm} onOpenChange={value => { if (!busy) setConfirm(value) }} title="Disconnect GitLab?"
      description={configured && status.username ? `Commit will lose access through @${status.username}.` : undefined}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void disconnect()}>{busy ? "Disconnecting…" : "Disconnect"}</Button></>}>
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    </ManagementDialog>
  </section>
}
