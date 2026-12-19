import React from "react"
import { ExternalLink, GitBranch, GitPullRequest } from "lucide-react"
import { canUseSessionGit, type Session, type SessionGitRepository } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage, Field, ManagementDialog } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"
import { currentPullRequest, draftPullRequestState, matchesPullRequest, pullRequestAction, pullRequestBase, pullRequestBranchGuard, updateGitStatus, upstreamSummary, type OpenedPullRequest } from "./sessionGitState"

export function SessionGit({ session, completedTurn, busy }: { session: Session; completedTurn?: string; busy: boolean }) {
  const { id, sandboxId, status, writerEpoch } = session
  const ready = Boolean(sandboxId) && canUseSessionGit(status)
  const [{ repositories, truncated, failed }, setGitStatus] = React.useReducer(updateGitStatus,
    { repositories: [], truncated: false, failed: false })
  const [path, setPath] = React.useState("")
  const [draft, setDraft] = React.useState<SessionGitRepository | null>(null)
  const [opened, setOpened] = React.useState<OpenedPullRequest>()
  const [refresh, setRefresh] = React.useState(0)

  React.useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    void api.sessionGit(id, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setGitStatus(result)
      setOpened(current => {
        if (!current) return
        const repo = result.repositories.find(repo => repo.path === current.path)
        return (repo ? !repo.openPullRequest && matchesPullRequest(repo, current) : result.truncated) ? current : undefined
      })
    }).catch(() => {
      if (!controller.signal.aborted) setGitStatus(null)
    })
    return () => controller.abort()
  }, [id, sandboxId, writerEpoch, ready, refresh, completedTurn])

  const repo = repositories.find(item => item.path === path) ?? repositories[0]
  const matchingPR = repo && currentPullRequest(repo, opened)
  const draftState = draft && draftPullRequestState(repositories, draft, opened)
  const draftRepo = draftState?.repo
  const draftPR = draftState?.pullRequest
  const action = repo && pullRequestAction(repo, matchingPR)
  const branchGuard = repo && pullRequestBranchGuard(repo)
  const canOpen = ready && !busy && !failed && !branchGuard && Boolean(repo?.branch && repo.lastCommit)
  const ahead = repo?.ahead == null ? "" : ` · ↑${repo.ahead}`
  const branch = repo?.branch ?? "Detached HEAD"
  const worktree = repo && `${repo.dirty ? "Dirty" : "Clean"} · ${repo.lastCommit?.id.slice(0, 7) ?? "No commits"}${ahead}`
  const summary = repo && `${repo.repository} · ${branch} · ${worktree}`
  const fullSummary = [summary, repo && upstreamSummary(repo), repo?.lastCommit?.subject,
    failed ? "Git status could not be refreshed" : truncated && "Git status is incomplete"].filter(Boolean).join("\n")
  const refreshStatus = () => setRefresh(value => value + 1)

  return <>
    {!repo && ready && (failed || truncated) && <Button variant="ghost" size="sm" onClick={refreshStatus}
      title={failed ? "Git status could not be loaded" : "Git status is incomplete"}>
      <GitBranch size={15} />Retry Git status
    </Button>}
    {repo && sandboxId && (
      <>
        {repositories.length > 1 && <SearchSelect compact label="Repository" value={repo.path}
          options={repositories.map(item => ({ value: item.path, label: `${item.repository} (${item.path})` }))}
          onChange={setPath} />}
        <Button variant="ghost" size="sm" className="session-git-summary" data-dirty={repo.dirty || undefined}
          title={`${fullSummary}\nClick to refresh Git status`}
          disabled={!ready} onClick={refreshStatus}>
          <GitBranch size={15} /><span className="max-w-32 truncate session-git-detail">{repo.repository}</span>
          <span aria-hidden className="session-git-detail">·</span><span className="max-w-32 truncate">{branch}</span>
          <span aria-hidden className="session-git-detail">·</span><span className="session-git-detail">{worktree}</span>
          {(failed || truncated) && <span>· {failed ? "Stale" : "Partial"}</span>}
        </Button>
        {matchingPR && <Button asChild variant="ghost" size="sm">
          <a href={matchingPR.url} target="_blank" rel="noreferrer"><ExternalLink size={15} />View PR</a>
        </Button>}
        {action && <Button variant="ghost" size="sm" disabled={!canOpen}
          title={!canOpen && ready && !busy ? failed ? "Refresh Git status before opening a pull request"
            : branchGuard ?? "Check out a branch with at least one commit" : undefined}
          onClick={() => setDraft(repo)}>
          <GitPullRequest size={15} />{action}
        </Button>}
        {action && branchGuard && !failed && <span className="session-git-note" role="note">{branchGuard}</span>}
      </>
    )}
    {draft && <DraftPullRequest id={id} repo={draftRepo ?? draft} disabled={!ready || busy || failed || !draftRepo}
      updating={Boolean(draftPR)}
      initialBaseBranch={draftPR?.baseBranch}
      onClose={() => setDraft(null)}
      onOpened={(url, baseBranch) => {
        if (draftRepo?.lastCommit) {
          setOpened({ path: draftRepo.path, repository: draftRepo.repository, branch: draftRepo.branch, commit: draftRepo.lastCommit.id, url, baseBranch })
        }
        setDraft(null)
      }} />}
  </>
}

function DraftPullRequest({ id, repo, disabled, updating, initialBaseBranch, onClose, onOpened }: {
  id: string; repo: SessionGitRepository; disabled: boolean; updating: boolean; initialBaseBranch?: string;
  onClose: () => void; onOpened: (url: string, baseBranch: string | undefined) => void;
}) {
  const [baseBranch, setBaseBranch] = React.useState(initialBaseBranch ?? "")
  const base = pullRequestBase(updating, initialBaseBranch, baseBranch)
  const branchGuard = pullRequestBranchGuard(repo, base)
  const [title, setTitle] = React.useState(repo.lastCommit?.subject || repo.branch || "")
  const [body, setBody] = React.useState(repo.lastCommit?.body || (repo.lastCommit ? `- ${repo.lastCommit.subject}` : ""))
  const [draft, setDraft] = React.useState(false)
  const [error, setError] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const formId = React.useId()
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (saving || disabled || branchGuard || !repo.branch || !repo.lastCommit || !title.trim()) return
    setSaving(true)
    setError("")
    try {
      const { url } = await api.openPullRequest(id, {
        path: repo.path, repository: repo.repository, branch: repo.branch,
        commit: repo.lastCommit.id, title, body, baseBranch: base, updateExisting: updating || !base || undefined,
        draft: draft || undefined,
      })
      onOpened(url, base)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }
  return <ManagementDialog open onOpenChange={open => { if (!open && !saving) onClose() }}
    title={updating ? "Update pull request" : "Open pull request"}
    description={updating ? `Push ${repo.branch} to ${repo.repository} to update the pull request, or open a new one if it was closed.`
      : `Push ${repo.branch} to ${repo.repository} and open a pull request.`}
    footer={<>
      <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
      <Button type="submit" form={formId} disabled={disabled || saving || Boolean(branchGuard) || !title.trim()}>
        {updating ? (saving ? "Updating…" : "Update PR") : (saving ? "Opening…" : "Open PR")}
      </Button>
    </>}>
    <form id={formId} className="grid gap-4" onSubmit={submit}>
      {repo.dirty && <p className="management-muted">Uncommitted changes will not be included.</p>}
      {updating && <p className="management-muted">Title, description, and the draft option are used only if a new pull request is opened.</p>}
      {branchGuard && <p className="management-muted" role="note">{branchGuard}</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Field label="Base branch" hint={updating ? "The existing pull request keeps its base branch." : "Leave blank to use the repository’s default branch."}>
        <input value={updating ? base ?? "" : baseBranch} readOnly={updating} disabled={saving} onChange={event => setBaseBranch(event.target.value)} />
      </Field>
      <Field label="Title"><input required maxLength={256} value={title} disabled={saving} onChange={event => setTitle(event.target.value)} /></Field>
      <Field label="Description"><textarea rows={5} maxLength={65_536} value={body} disabled={saving} onChange={event => setBody(event.target.value)} /></Field>
      <label className="management-check">
        <input type="checkbox" checked={draft} disabled={saving} onChange={event => setDraft(event.target.checked)} /> Create as draft
      </label>
    </form>
  </ManagementDialog>
}
