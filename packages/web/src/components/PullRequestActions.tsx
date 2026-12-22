import React from "react"
import { ArrowRight, Check, Clock, GitMerge, GitPullRequest, GitPullRequestClosed, X } from "lucide-react"
import type { PullRequestDetails, PullRequestMergeMethod, PullRequestRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import { accessNote, changeNumber, mergeLabels, reviewStatus } from "./pullRequestState"

type Action = "merge" | "close" | "reopen"
const saving = { merge: "Merging…", close: "Closing…", reopen: "Reopening…" }

export function PullRequestActions({ sessionId, pullRequest, details, onChanged }: {
  sessionId: string; pullRequest: PullRequestRef; details: PullRequestDetails; onChanged: () => void
}) {
  // The card keeps the details it opened with, so a refresh can never swap in commits the user has not seen.
  const [confirming, setConfirming] = React.useState<{ action: Action; details: PullRequestDetails }>()
  const ask = (action: Action) => setConfirming({ action, details })
  if (details.state === "merged") return null
  if (confirming) {
    return <Confirm sessionId={sessionId} pullRequest={pullRequest} {...confirming}
      onClose={() => setConfirming(undefined)} onDone={() => { setConfirming(undefined); onChanged() }} />
  }
  const canWrite = details.access === "write"
  const note = accessNote(details)
  const status = reviewStatus(details)
  const Icon = status.tone === "success" ? Check : status.tone === "danger" ? X : Clock
  return <footer className="pull-request-actions">
    {details.state === "open" ? <>
      <div data-tone={status.tone} role="status"><Icon size={14} aria-hidden /><span><strong title={status.detail}>{status.value}</strong>{status.tone !== "success" && <small>{status.detail}</small>}{note && <small>{note}</small>}</span></div>
      <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => ask("close")}><GitPullRequestClosed /> Close</Button>
      <Button size="sm" disabled={!status.canMerge} onClick={() => ask("merge")}><GitMerge /> Merge</Button>
    </> : <>
      <div role="status"><span><strong>Closed</strong><small>It was closed without merging</small>{note && <small>{note}</small>}</span></div>
      <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => ask("reopen")}><GitPullRequest /> Reopen</Button>
    </>}
  </footer>
}

const icons = { merge: GitMerge, close: GitPullRequestClosed, reopen: GitPullRequest }
const methodNames: Record<PullRequestMergeMethod, string> = { squash: "Squash", merge: "Merge commit", rebase: "Rebase" }
const methodHints: Record<PullRequestMergeMethod, string> = {
  squash: "Combines every commit into one on the base branch.",
  merge: "Keeps every commit and adds a merge commit.",
  rebase: "Replays each commit onto the base branch, with no merge commit.",
}

/**
 * Asks in place, as GitHub's merge box does: the card replaces the footer and says
 * exactly which pull request, which branches and how much changes before anything happens.
 */
function Confirm({ sessionId, pullRequest, action, details, onClose, onDone }: {
  sessionId: string; pullRequest: PullRequestRef; action: Action; details: PullRequestDetails; onClose: () => void; onDone: () => void
}) {
  const methods = details.mergeMethods ?? []
  const name = `${details.repository.split("/").at(-1)}${changeNumber(details.repository, details.number)}`
  const [method, setMethod] = React.useState<PullRequestMergeMethod>(methods[0] ?? "squash")
  const [commitTitle, setCommitTitle] = React.useState(`${details.title} (${changeNumber(details.repository, details.number)})`.slice(0, 256))
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const card = React.useRef<HTMLFormElement>(null)
  const hasTitle = action === "merge" && method !== "rebase"
  React.useEffect(() => {
    card.current?.querySelector<HTMLElement>("input, button[type=submit]")?.focus()
  }, [])
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (busy || (hasTitle && !commitTitle.trim())) return
    setBusy(true)
    setError("")
    try {
      await api.changePullRequest(sessionId, action === "merge"
        ? { ...pullRequest, action, method, headSha: details.headSha, ...(hasTitle && { commitTitle }) }
        : { ...pullRequest, action })
      onDone()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }
  const Icon = icons[action]
  const status = reviewStatus(details)
  const StatusIcon = status.tone === "success" ? Check : status.tone === "danger" ? X : Clock
  const verb = action === "merge" ? "Merge" : action === "close" ? "Close" : "Reopen"
  const confirm = action === "merge" ? `Confirm ${mergeLabels[method].toLowerCase()}` : `${verb} ${details.noun}`
  const files = `${details.changedFiles} ${details.changedFiles === 1 ? "file" : "files"}`
  return <form ref={card} className="pull-request-confirm" data-action={action} aria-label={`${verb} ${name}`} onSubmit={submit}
    onKeyDown={event => { if (event.key === "Escape" && !busy) { event.stopPropagation(); onClose() } }}>
    <header>
      <span className="pull-request-confirm-icon"><Icon size={16} aria-hidden /></span>
      <div>
        <strong>{verb} {name}</strong>
        <small title={details.title}>{details.title}</small>
      </div>
    </header>
    <p className="pull-request-confirm-route">
      <code>{details.branch}</code><ArrowRight size={13} aria-label="into" /><code>{details.baseBranch}</code>
      <span>{files} <span className="diff-added">+{details.additions}</span> <span className="diff-removed">−{details.deletions}</span></span>
    </p>
    {action === "merge" ? <>
      <p className="pull-request-confirm-status" data-tone={status.tone}><StatusIcon size={14} aria-hidden /><strong>{status.value}</strong><span>{status.detail}</span></p>
      {methods.length > 1 && <div className="pull-request-methods" role="radiogroup" aria-label="Merge method">
        {methods.map(item => <button key={item} type="button" role="radio" aria-checked={method === item} disabled={busy}
          onClick={() => setMethod(item)}>{methodNames[item]}</button>)}
      </div>}
      <p className="pull-request-confirm-note">{methodHints[method]} Merges as your {details.provider} account.</p>
      {hasTitle && <label className="pull-request-confirm-title"><span>Commit title</span>
        <input required maxLength={256} value={commitTitle} disabled={busy} onChange={event => setCommitTitle(event.target.value)} /></label>}
    </> : <p className="pull-request-confirm-note">{action === "close"
      ? "It won’t be merged. The branch stays, and you can reopen it later."
      : `It goes back to open on ${details.provider}.`}</p>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <div className="pull-request-confirm-buttons">
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="submit" size="sm" variant={action === "close" ? "destructive" : "default"} disabled={busy || (hasTitle && !commitTitle.trim())}>
        <Icon /> {busy ? saving[action] : confirm}
      </Button>
    </div>
  </form>
}
