import React from "react"
import { ArrowLeft, ChevronRight, File, LockKeyhole, Plus } from "lucide-react"
import { SkillRefSchema, type Skill, type SkillDetail, type SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import { useSkillCatalog } from "./useSkillCatalog"
import "./skills.css"

export function SkillsDialog({ onUse, onClose }: {
  onUse: (skill: SkillRef) => void
  onClose: () => void
}) {
  const [query, setQuery] = React.useState("")
  const { page, refresh } = useSkillCatalog(query)
  const [preview, setPreview] = React.useState<Skill>()
  const [detail, setDetail] = React.useState<SkillDetail>()
  const [previewError, setPreviewError] = React.useState("")
  const [retry, retryPreview] = React.useReducer(n => n + 1, 0)
  const error = preview ? previewError : page?.error
  const loading = !error && (preview ? !detail : !page || page.loading)

  React.useEffect(() => {
    if (!preview) return
    const controller = new AbortController()
    const { signal } = controller
    setPreviewError("")
    void api.skill(preview.name, signal)
      .then(result => { if (!signal.aborted) setDetail(result) })
      .catch(err => { if (!signal.aborted) setPreviewError(errorMessage(err)) })
    return () => controller.abort()
  }, [preview, retry])

  const attach = (skill: Skill) => onUse(SkillRefSchema.parse(skill))
  return <ManagementDialog open onOpenChange={open => { if (!open) onClose() }}
    title="Skills" description="From LiteLLM Skills Hub"
    footer={preview && <>
      <Button variant="ghost" onClick={() => { setPreview(undefined); setDetail(undefined) }}><ArrowLeft /> All skills</Button>
      <Button disabled={!detail} onClick={() => detail && attach(detail.skill)}>
        Use in chat
      </Button>
    </>}>
    <div className="skill-library">
      {preview ? <>
        <h3>{preview.name}</h3>
        {detail && <>
          <div className="skill-files">
            {detail.files.map(file => <span key={file}><File size={13} />{file}</span>)}
          </div>
          <pre tabIndex={0} aria-label="SKILL.md">{detail.instructions}</pre>
        </>}
      </> : <>
        <SearchField placeholder="Search skills" value={query} onChange={setQuery} />
        {page?.skills.map(skill => <div className="skill-row" key={skill.name}>
          <button type="button" disabled={!skill.portable} onClick={() => setPreview(skill)}>
            <span>
              <strong>{skill.name}</strong>
              {skill.visibility === "private" && <LockKeyhole size={12} aria-label="Private" />}
              {skill.version && <small>{skill.version}</small>}
              {skill.portable && <ChevronRight size={14} aria-hidden />}
            </span>
            <p>{skill.portable ? skill.description : "No downloadable SKILL.md"}</p>
          </button>
          {skill.portable && <Button variant="ghost" size="icon"
            title="Use in chat" aria-label={`Add ${skill.name} to chat`}
            onClick={() => attach(skill)}><Plus /></Button>}
        </div>)}
        {!loading && !error && page && (page.more
          ? <Button variant="outline" size="sm" onClick={page.more}>Load more</Button>
          : !page.skills.length && <p role="status">{query ? "No matching skills." : "No skills available for this account."}</p>)}
      </>}
      {loading && <p role="status">{preview ? "Loading instructions…" : "Loading skills…"}</p>}
      {error && <ErrorNotice>{error} <Button variant="ghost" size="sm" onClick={preview ? retryPreview : refresh}>Retry</Button></ErrorNotice>}
    </div>
  </ManagementDialog>
}
