import React from "react"
import { ArrowLeft, ChevronRight, ExternalLink, File, LockKeyhole, Plus, RefreshCw } from "lucide-react"
import { SkillRefSchema, type Skill, type SkillDetail, type SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { useSkillCatalog } from "./useSkillCatalog"
import "./skills.css"

interface SkillsProps {
  onUse: (skill: SkillRef) => void
  hubUrl?: string
}

export function SkillsPanel({ onUse, hubUrl }: SkillsProps) {
  const [query, setQuery] = React.useState("")
  const [adding, setAdding] = React.useState(false)
  const [preview, setPreview] = React.useState<Skill>()
  const { page, refresh } = useSkillCatalog(query)
  const loading = !page || page.loading
  const attach = (skill: Skill) => onUse(SkillRefSchema.parse(skill))

  return <div className="management-panel skills-panel">
    <div className="panel-content">
      {preview ? <SkillPreview skill={preview} onBack={() => setPreview(undefined)} onUse={attach} /> : <>
        <PanelHeader title="Skills" description="From LiteLLM Skills Hub. Type / in chat to use a skill.">
          <Button variant="outline" onClick={refresh} disabled={loading}><RefreshCw /> Refresh</Button>
          <Button aria-expanded={adding} aria-controls={adding ? "add-skill" : undefined} onClick={() => setAdding(!adding)}>
            <Plus /> Add skill
          </Button>
        </PanelHeader>
        {adding && <section id="add-skill" className="skill-setup">
          <div>
            <h2>Add a skill in LiteLLM</h2>
            <p>In Skills Hub, choose <strong>Register your skill</strong> and upload a ZIP with <code>SKILL.md</code> at the root or import a source URL.</p>
            <p>A LiteLLM proxy admin reviews submissions from internal users. After publication, select Refresh.</p>
          </div>
          {hubUrl && <Button asChild variant="outline">
            <a href={hubUrl} target="_blank" rel="noreferrer">Open Skills Hub <ExternalLink /></a>
          </Button>}
        </section>}
        <SearchField placeholder="Search skills" value={query} onChange={setQuery} />
        <div className="skill-library">
          {page?.skills.map(skill => <div className="skill-row" key={skill.name}>
            <button type="button" disabled={!skill.portable} onClick={() => setPreview(skill)}>
              <span>
                <strong>{skill.name}</strong>
                {skill.visibility === "private" && <LockKeyhole size={13} aria-label="Private" />}
                {skill.version && <small>{skill.version}</small>}
                {skill.portable && <ChevronRight size={14} aria-hidden />}
              </span>
              <p>{skill.portable ? skill.description : "No downloadable SKILL.md"}</p>
            </button>
            {skill.portable && <Button variant="ghost" aria-label={`Use ${skill.name} in chat`} onClick={() => attach(skill)}>
              Use in chat
            </Button>}
          </div>)}
          {loading ? <p role="status">Loading skills…</p>
            : page.error ? <ErrorNotice>{page.error} <Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
            : page.more ? <Button variant="outline" onClick={page.more}>Load more</Button>
            : !page.skills.length && <p role="status">{query ? "No matching skills." : "No skills available for this account."}</p>}
        </div>
      </>}
    </div>
  </div>
}

function SkillPreview({ skill, onBack, onUse }: { skill: Skill; onBack: () => void; onUse: (skill: Skill) => void }) {
  const [detail, setDetail] = React.useState<SkillDetail>()
  const [error, setError] = React.useState("")
  const [retry, refresh] = React.useReducer(n => n + 1, 0)

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError("")
    void api.skill(skill.name, signal)
      .then(result => { if (!signal.aborted) setDetail(result) })
      .catch(err => { if (!signal.aborted) setError(errorMessage(err)) })
    return () => controller.abort()
  }, [skill.name, retry])

  return <>
    <Button className="skill-back" variant="ghost" onClick={onBack}><ArrowLeft /> All skills</Button>
    <PanelHeader title={skill.name} description={(detail?.skill ?? skill).description}>
      <Button disabled={!detail} onClick={() => detail && onUse(detail.skill)}>Use in chat</Button>
    </PanelHeader>
    {detail ? <div className="skill-preview">
      <div className="skill-files">
        {detail.files.map(file => <span key={file}><File size={13} />{file}</span>)}
      </div>
      <pre tabIndex={0} aria-label="SKILL.md">{detail.instructions}</pre>
    </div> : error ? <ErrorNotice>{error} <Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
      : <p role="status">Loading instructions…</p>}
  </>
}
