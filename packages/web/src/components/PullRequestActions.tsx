import React from "react"
import { Check, Clock, GitMerge, GitPullRequest, GitPullRequestClosed, X } from "lucide-react"
import type { PullRequestDetails, PullRequestMergeMethod, PullRequestRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage, Field, ManagementDialog, Select } from "./ManagementUI"
import { accessNote, changeNumber, mergeLabels, reviewStatus } from "./pullRequestState"

type Action = "merge" | "close" | "reopen"
const saving = { merge: "Merging…", close: "Closing…", reopen: "Reopening…" }

export function PullRequestActions({ sessionId, pullRequest, details, onChanged }: {
  sessionId: string; pullRequest: PullRequestRef; details: PullRequestDetails; onChanged: () => void
}) {
  // The dialog keeps the details it opened with, so a refresh can never swap in commits the user has not seen.
  const [confirming, setConfirming] = React.useState<{ action: Action; details: PullRequestDetails }>()
  const ask = (action: Action) => setConfirming({ action, details })
  if (details.state === "merged") return null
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
    {confirming && <Confirm sessionId={sessionId} pullRequest={pullRequest} {...confirming}
      onClose={() => setConfirming(undefined)} onDone={() => { setConfirming(undefined); onChanged() }} />}
  </footer>
}

function Confirm({ sessionId, pullRequest, action, details, onClose, onDone }: {
  sessionId: string; pullRequest: PullRequestRef; action: Action; details: PullRequestDetails; onClose: () => void; onDone: () => void
}) {
  const methods = details.mergeMethods ?? []
  const name = `${details.repository.split("/").at(-1)}${changeNumber(details.repository, details.number)}`
  const [method, setMethod] = React.useState<PullRequestMergeMethod>(methods[0] ?? "squash")
  const [commitTitle, setCommitTitle] = React.useState(`${details.title} (${changeNumber(details.repository, details.number)})`.slice(0, 256))
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const formId = React.useId()
  const hasTitle = action === "merge" && method !== "rebase"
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
  const label = action === "merge" ? mergeLabels[method] : action === "close" ? `Close ${details.noun}` : `Reopen ${details.noun}`
  const files = `${details.changedFiles} ${details.changedFiles === 1 ? "file" : "files"}`
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }}
    title={`${action === "merge" ? "Merge" : action === "close" ? "Close" : "Reopen"} ${name}?`}
    description={action === "merge" ? `${files} will go from ${details.branch} into ${details.baseBranch}, using your ${details.provider} account.`
      : action === "close" ? "It won’t be merged. The branch stays, and you can reopen it later." : `It goes back to open on ${details.provider}.`}
    footer={<>
      <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="submit" form={formId} variant={action === "close" ? "destructive" : "default"} disabled={busy || (hasTitle && !commitTitle.trim())}>
        {busy ? saving[action] : label}
      </Button>
    </>}>
    <form id={formId} className="grid gap-4" onSubmit={submit}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {action !== "merge" && <p>{details.title}</p>}
      {action === "merge" && methods.length > 1 && <Field label="Method">
        <Select value={method} disabled={busy} onChange={event => setMethod(event.target.value as PullRequestMergeMethod)}>
          {methods.map(item => <option key={item} value={item}>{mergeLabels[item]}</option>)}
        </Select>
      </Field>}
      {hasTitle && <Field label="Commit title"><input required maxLength={256} value={commitTitle} disabled={busy} onChange={event => setCommitTitle(event.target.value)} /></Field>}
    </form>
  </ManagementDialog>
}
