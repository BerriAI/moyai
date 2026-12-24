import React from "react"
import type { Skill, SkillDetail, SkillOperation } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { gatewayAction, useGatewayTask } from "./gatewayActions"

interface Submission {
  id: string; skill_name: string; submitted_by: string; revision: number
  status: string; rejection_reason?: string; can_edit: boolean; has_archive: boolean
  proposal: { description?: string; version?: string }
}
type Version = { id: string; version?: string; published_at?: string; content_kind: string }
type Props = { actions: string[]; done: (message: string) => void; close: () => void }
export function skillAction<T = { status?: string }>(operation: SkillOperation, signal?: AbortSignal) {
  return gatewayAction<T>({ group: "skills", operation }, signal)
}

async function readZip(file?: File) {
  if (!file || file.size > 10 * 1024 * 1024) throw new Error("Choose a ZIP up to 10 MB.")
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error("Couldn’t read the archive. Choose another file."))
    reader.onload = () => resolve(String(reader.result).split(",")[1])
    reader.readAsDataURL(file)
  })
}

export const importModes = ["Paste Markdown", "Upload ZIP", "Repository"]

// With `write`, a new skill also offers the from-scratch composer as its first choice.
// A chosen ZIP is not kept: the file input cannot show it again.
export interface EditorDraft { markdown: string; url: string; path: string; version: string }

export function SkillEditor({ detail, actions, close, done, initialMode, write, draft }: Props & {
  detail?: SkillDetail; initialMode?: string; write?: (draft: EditorDraft) => void; draft?: EditorDraft
}) {
  const [mode, setMode] = React.useState(initialMode ?? (!detail || detail.files.length > 1 ? "Upload ZIP" : "Write"))
  const [markdown, setMarkdown] = React.useState(draft?.markdown ?? detail?.instructions ?? "---\nname: \ndescription: \n---\n\n")
  const [url, setUrl] = React.useState(draft?.url ?? "")
  const [path, setPath] = React.useState(draft?.path ?? "")
  const [file, setFile] = React.useState<File>()
  const [version, setVersion] = React.useState(draft?.version ?? "")
  const { busy, error, run } = useGatewayTask()
  const modes = detail ? detail.files.length > 1 ? ["Upload ZIP"] : ["Write", "Upload ZIP"] : importModes
  const writing = mode === "Write" || mode === "Paste Markdown"
  const submit = () => run(async () => {
    const next = version.trim() || undefined
    let operation: SkillOperation
    if (mode === "Repository") {
      operation = { action: "import", source: { url: url.trim(), path: path.trim() || undefined }, version: next }
    } else {
      const archive = writing ? { markdown } : { zip_base64: await readZip(file) }
      if (detail) {
        if (!detail.skill.updatedAt) throw new Error("Missing revision. Refresh the skill before editing.")
        operation = { action: "replace_archive", name: detail.skill.name, expected_updated_at: detail.skill.updatedAt, archive, version: next }
      } else operation = { action: "upload", archive, version: next }
    }
    const result = await skillAction(operation)
    done(result.status === "pending_review" ? "Submitted for review. Track it in Submissions." : "Skill saved.")
  })
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }}
    title={detail ? "Edit " + detail.skill.name : "Add skill"} wide={writing}
    footer={<><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button form="skill-editor" type="submit" disabled={busy}>{busy ? "Saving…" : actions.includes("approve")
        ? detail ? "Save changes" : "Add skill" : "Submit for review"}</Button></>}>
    <form className="gateway-form" id="skill-editor" onSubmit={e => { e.preventDefault(); void submit() }}>
      {modes.length > 1 && <div className="management-filters">
        {write && <button type="button" aria-pressed={false} disabled={busy}
          onClick={() => write({ markdown, url, path, version })}>Write</button>}
        {modes.map(item =>
        <button type="button" key={item} aria-pressed={item === mode} onClick={() => { if (item !== mode) setFile(undefined); setMode(item) }}>{item}</button>)}</div>}
      {writing ? <Field label="SKILL.md" hint="Include a lowercase name, description and instructions.">
        <textarea rows={12} required spellCheck={false} value={markdown} onChange={e => setMarkdown(e.target.value)} />
      </Field> : mode === "Repository" ? <>
        <Field label="Repository URL"><input type="url" required value={url} onChange={e => setUrl(e.target.value)} /></Field>
        <Field label="Skill directory (optional)"><input value={path} placeholder="skills/my-skill" onChange={e => setPath(e.target.value)} /></Field>
      </> : <Field label="Skill ZIP" hint="Include SKILL.md and all supporting files. Up to 10 MB.">
        <input type="file" required accept=".zip" onChange={e => setFile(e.target.files?.[0])} />
      </Field>}
      <Field label="Version (optional)"><input value={version} placeholder={detail?.skill.version ?? "1.0.0"} onChange={e => setVersion(e.target.value)} /></Field>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

export function SkillSubmissions({ actions, done, close }: Props) {
  const [page, setPage] = React.useState<{ submissions: Submission[]; has_more: boolean }>()
  const limit = 20
  const [offset, setOffset] = React.useState(0)
  const [loadError, setLoadError] = React.useState("")
  const [selected, select] = React.useState<Submission>()
  const [reason, setReason] = React.useState("")
  const { busy, error, run, clearError } = useGatewayTask()
  const [attempt, reload] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    const controller = new AbortController()
    setPage(undefined)
    setLoadError("")
    void skillAction<NonNullable<typeof page>>({ action: "submissions", offset, limit }, controller.signal)
      .then(data => { if (!controller.signal.aborted) setPage(data) }).catch(e => { if (!controller.signal.aborted) setLoadError(errorMessage(e)) })
    return () => controller.abort()
  }, [offset, attempt])
  const review = (item: Submission, action: "approve" | "reject" | "withdraw") => run(async () => {
    await skillAction({ action, submission_id: item.id, expected_revision: item.revision,
      ...(action === "reject" && reason.trim() ? { reason: reason.trim() } : {}) })
    done(action === "approve" ? "Skill approved." : action === "reject" ? "Submission rejected." : "Submission withdrawn.")
  })
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }} title="Submissions">
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {loadError && <ErrorNotice>{loadError}
      {offset > 0 && <Button variant="ghost" onClick={() => setOffset(offset - limit)}>Previous</Button>}
      <Button variant="ghost" onClick={reload}>Retry</Button>
    </ErrorNotice>}
    {selected ? <div className="gateway-form">
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
        select(undefined); setReason(""); clearError(); setPage(undefined); reload()
      }}>Back to submissions</Button>
      <strong>{selected.skill_name} · {selected.status.replaceAll("_", " ")}</strong>
      <p>{selected.proposal.description === "[private link omitted]"
        ? "This description contains a private link. Review the submission in Skills Hub before approving."
        : selected.proposal.description}</p>
      <small>Submitted by {selected.submitted_by} · Revision {selected.revision}</small>
      {selected.rejection_reason && <p>{selected.rejection_reason}</p>}
      {selected.has_archive && <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
        await skillAction({ action: "download_submission", submission_id: selected.id })
      })}>Download for review</Button>}
      {selected.status === "pending_review" && actions.includes("approve") && <>
        <Field label="Reason if rejected (optional)"><input maxLength={2000} value={reason} onChange={e => setReason(e.target.value)} /></Field>
        <div className="management-heading-actions">
          <Button disabled={busy} variant="outline" onClick={() => void review(selected, "reject")}>Reject</Button>
          <Button disabled={busy} onClick={() => void review(selected, "approve")}>Approve</Button>
        </div>
      </>}
      {selected.can_edit && actions.includes("withdraw") && <Button variant="outline" disabled={busy} onClick={() => void review(selected, "withdraw")}>Withdraw</Button>}
    </div> : page ? <>
      {page.submissions.map(item => <button className="management-row integration-link" key={item.id} onClick={() => select(item)}>
        <span className="management-row-copy"><strong>{item.skill_name}</strong><small>{item.submitted_by}</small></span>
        <span className="management-muted">{item.status.replaceAll("_", " ")}</span>
      </button>)}
      {!page.submissions.length && <p>No submissions yet.</p>}
      {offset > 0 && <Button variant="ghost" onClick={() => setOffset(offset - limit)}>Previous</Button>}
      {page.has_more && <Button variant="ghost" onClick={() => setOffset(offset + limit)}>Next</Button>}
    </> : !loadError && <p role="status">Loading submissions…</p>}
  </ManagementDialog>
}

export function SkillOptions({ skill, actions, done, close }: Props & { skill: Skill }) {
  const { name } = skill
  const [versions, setVersions] = React.useState<Version[]>([])
  const [offset, setOffset] = React.useState<number | null>(0)
  const [confirm, setConfirm] = React.useState<"delete" | Version>()
  const { busy, error, run } = useGatewayTask()
  const load = () => run(async () => {
    const page = await skillAction<{ versions: Version[]; next_offset: number | null }>({ action: "versions", name, offset: offset ?? 0 })
    setVersions(rows => [...rows, ...page.versions])
    setOffset(page.next_offset)
  })
  return <ManagementDialog open title={name} onOpenChange={open => { if (!open && !busy) close() }}>
    <div className="gateway-form">
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {confirm ? <>
        <p>{confirm === "delete" ? "Delete this skill from the gateway?" : "Restore the selected version as a new revision?"}</p>
        <Button disabled={busy} onClick={() => void run(async () => {
          await skillAction(confirm === "delete" ? { action: "delete", name } : {
            action: "restore", name, expected_skill_id: skill.id, expected_updated_at: skill.updatedAt, version_id: confirm.id,
          })
          done(confirm === "delete" ? "Skill deleted." : "Version restored.")
        })}>{confirm === "delete" ? "Confirm deletion" : "Restore version"}</Button>
        <Button variant="ghost" onClick={() => setConfirm(undefined)}>Cancel</Button>
      </> : <>
        {skill.portable && <Button variant="outline" disabled={busy} onClick={() => void run(async () => { await skillAction({ action: "download", name }) })}>Download ZIP</Button>}
        {versions.map(v => <div className="management-row" key={v.id}>
          <span className="management-row-copy">{v.version || v.id}<small>{v.published_at && new Date(v.published_at).toLocaleString()}</small></span>
          {v.content_kind === "stored_archive" && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
            await skillAction({ action: "download_version", name, version_id: v.id })
          })}>Download</Button>}
          {v.content_kind === "stored_archive" && actions.includes("restore") && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(v)}>Restore</Button>}
        </div>)}
        {offset !== null && <Button variant="outline" disabled={busy} onClick={() => void load()}>{offset ? "More versions" : "Version history"}</Button>}
        {offset === null && !versions.length && <p>No previous versions.</p>}
        {actions.includes("publish") && <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
          await skillAction({ action: skill.visibility === "public" ? "unpublish" : "publish", name })
          done("Visibility updated.")
        })}>{skill.visibility === "public" ? "Make private" : "Make public"}</Button>}
        {actions.includes("delete") && <Button variant="ghost" onClick={() => setConfirm("delete")}>Delete skill</Button>}
      </>}
    </div>
  </ManagementDialog>
}
