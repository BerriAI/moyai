import React from "react"
import { ExternalLink, FolderGit2, GitBranch, Gitlab, LockKeyhole, RefreshCw, Webhook, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type GitHubRepository, type GitProviderId, type GitProviderStatus } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import "./github-access.css"

/** What the shared card needs to know about a provider that is configured by environment variables. */
export interface GitProviderInfo {
  id: GitProviderId
  label: string
  icon: LucideIcon
  changeNoun: string
  repositoryNoun: string
  envPrefix: string
  webhookEvents: string[]
}

export const gitProviders: GitProviderInfo[] = [{
  id: "gitlab", label: "GitLab", icon: Gitlab, changeNoun: "merge request", repositoryNoun: "project", envPrefix: "GITLAB",
  webhookEvents: ["Merge request events", "Comments", "Pipeline events", "Job events"],
}]

function canViewProjects(status: GitProviderStatus | null, workspace: boolean) {
  return status?.configured === true && (workspace ? status.bot && !status.connected : status.connected)
}

/** Account linking, repositories and webhook details for a Git provider other than GitHub. */
export function GitProviderAccess({ provider, workspace, result, returnError }: {
  provider: GitProviderInfo; workspace: boolean; result?: string | null; returnError?: string | null
}) {
  const { id: providerId, label, icon: Icon, changeNoun, repositoryNoun, envPrefix } = provider
  const [status, setStatus] = React.useState<GitProviderStatus | null>(null)
  const [repos, setRepos] = React.useState<GitHubRepository[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [actionError, setActionError] = React.useState(returnError ?? "")
  const [open, setOpen] = React.useState(false)
  const [setupOpen, setSetupOpen] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const requestId = React.useRef(0)
  const refresh = React.useCallback(async () => {
    const id = ++requestId.current
    setLoading(true); setError("")
    try {
      const next = await api.gitProviderStatus(providerId)
      if (id !== requestId.current) return
      setStatus(next)
      if (canViewProjects(next, workspace)) {
        const catalog = await api.gitProviderRepositories(providerId)
        if (id === requestId.current) setRepos(catalog.repositories)
      } else setRepos([])
    } catch (e) { if (id === requestId.current) { setError(errorMessage(e)); setRepos([]) } }
    finally { if (id === requestId.current) setLoading(false) }
  }, [providerId, workspace])
  React.useEffect(() => {
    if (!returnError) return
    setActionError(returnError)
  }, [returnError])
  React.useEffect(() => {
    void refresh()
    return () => { requestId.current++ }
  }, [refresh])

  async function disconnect() {
    setBusy(true); setActionError("")
    try {
      await api.disconnectGitProvider(providerId)
      setConfirm(false)
      setOpen(false)
      await refresh()
    } catch (e) { setActionError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  const configured = status?.configured === true
  const host = configured ? status.host : ""
  const description = loading && !status ? `Checking ${label} access…`
    : !configured ? `${label} is not configured on this deployment. An admin can set ${envPrefix}_URL, ${envPrefix}_CLIENT_ID and ${envPrefix}_CLIENT_SECRET.`
    : workspace ? `${label} is configured on ${host}. Manage the app credentials on this deployment.`
    : status.connected ? `Linked as @${status.username} on ${host}. Moyai pushes and opens ${changeNoun}s as you.`
    : status.oauth ? `Link your ${host} account so Moyai can clone, push and open ${changeNoun}s as you.`
    : `Moyai uses the deployment's ${label} bot on ${host}. Account linking is not configured.`
  const query = search.trim().toLowerCase()
  const filtered = query ? repos.filter(repo => repo.fullName.toLowerCase().includes(query)) : repos

  return <section aria-label={`${label} repository access`}>
    <div className="management-row integration-access">
      <Icon size={21} />
      <div className="management-row-copy"><h2>{label}</h2><p>{description}</p></div>
      <div className="management-actions">
        {error ? <Button variant="outline" disabled={loading} onClick={() => void refresh()}>Retry</Button>
          : canViewProjects(status, workspace) &&
            <Button variant="outline" onClick={() => { setOpen(true); setSearch("") }}>View {repositoryNoun}s</Button>}
        {!workspace && configured && status.oauth && !status.connected && <Button variant="outline" asChild>
          <a href={`/api/${providerId}/oauth/start`}>Link account</a>
        </Button>}
        {!workspace && configured && status.connected && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
      </div>
    </div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!confirm && actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    {result === "connected" && configured && status.connected &&
      <p className="management-status active" role="status">{label} account linked.</p>}
    {workspace && configured && <div className="management-row integration-access">
      <Webhook size={21} aria-hidden />
      <div className="management-row-copy">
        <h2>{label} webhooks</h2>
        <p>Let {label} send {changeNoun} and CI activity to Moyai.</p>
        <span className={`management-status${status.webhook ? " active" : ""}`}>
          {status.webhook ? "Signing secret configured" : "Signing secret not configured"}
        </span>
      </div>
      <Button variant="outline" onClick={() => setSetupOpen(true)}>View setup</Button>
    </div>}

    <ManagementDialog open={setupOpen} onOpenChange={setSetupOpen} title={`${label} setup`}
      description={`Copy these values into ${label}.`}
      footer={<Button onClick={() => setSetupOpen(false)}>Done</Button>}>
      <div className="management-form">
        <CopyValue label="Webhook URL" value={`${window.location.origin}/hooks/${providerId}`} />
        <div className="github-webhook-events">
          <h3>Webhook events</h3>
          <p>Add the URL as a {repositoryNoun} or group webhook and subscribe to these events.</p>
          <ul>{provider.webhookEvents.map(event => <li key={event}>{event}</li>)}</ul>
        </div>
        <div className="github-webhook-signing">
          <h3>Signing secret</h3>
          <p>{configured && status.webhook
            ? <>Use the value of <code>{envPrefix}_WEBHOOK_SECRET</code> as the webhook's secret token.</>
            : <>Set <code>{envPrefix}_WEBHOOK_SECRET</code> on this deployment, then use the same value as the webhook's secret token.</>}</p>
        </div>
        {configured && status.oauth &&
          <CopyValue label="OAuth redirect URI" value={`${window.location.origin}/api/${providerId}/oauth/callback`} />}
      </div>
    </ManagementDialog>
    <ManagementDialog wide open={open} onOpenChange={setOpen} title={`${label} ${repositoryNoun}s`} description={host || undefined}
      footer={<>
        {configured && status.connected && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
        <Button onClick={() => { setOpen(false); void refresh() }}>Done</Button>
      </>}>
      <div className="management-toolbar">
        <SearchField value={search} onChange={setSearch} placeholder={`Search ${repositoryNoun}s`} />
        <Button variant="ghost" size="icon" aria-label={`Refresh ${label} access`} disabled={loading}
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
        title={search ? `No matching ${repositoryNoun}s` : `No ${repositoryNoun}s with write access`}
        description={search ? "Try another name." : `Moyai lists ${repositoryNoun}s where you can push branches.`} />}
    </ManagementDialog>
    <ManagementDialog open={confirm} onOpenChange={value => { if (!busy) setConfirm(value) }} title={`Disconnect ${label}?`}
      description={configured && status.username ? `Moyai will lose access through @${status.username}.` : undefined}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void disconnect()}>{busy ? "Disconnecting…" : "Disconnect"}</Button></>}>
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    </ManagementDialog>
  </section>
}
