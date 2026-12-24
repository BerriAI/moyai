import React from "react"
import { ArrowLeft, BookOpen, File, LockKeyhole, Plus, RefreshCw } from "lucide-react"
import { SkillRefSchema, type Skill, type SkillDetail, type SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { SkillEditor, SkillOptions, SkillSubmissions, importModes, type EditorDraft } from "./SkillManagement"
import { useGatewayActions } from "./gatewayActions"
import { SkillComposer, type ComposerDraft } from "./SkillComposer"
import { useSkillCatalog } from "./useSkillCatalog"
import "./skills.css"

// The hub's own visibility values, so each tab matches the Manage dialog's wording.
const labels = { all: "All", private: "Private", public: "Public" }
type Tab = keyof typeof labels

interface SkillsProps {
  onUse: (skill: SkillRef) => void
  hubUrl?: string
  query: string
  skillName: string | null
  onQueryChange: (query: string) => void
  onPreviewChange: (skillName: string | null) => void
}

export function SkillsPanel({ onUse, hubUrl, query, skillName, onQueryChange, onPreviewChange }: SkillsProps) {
  const actions = useGatewayActions()?.skills
  const [submissions, setSubmissions] = React.useState(false)
  const [managing, setManaging] = React.useState<Skill>()
  const [message, setMessage] = React.useState("")
  const done = (message: string) => {
    setMessage(message)
    setManaging(undefined)
    stopAdding()
    setSubmissions(false)
    onPreviewChange(null)
    refresh()
  }
  // One dialog adds a skill: written from scratch, or imported when the gateway allows uploads.
  const [adding, setAdding] = React.useState<string>()
  // Switching between writing and importing keeps what was entered on each side until the dialog closes.
  const drafts = React.useRef<{ composer?: ComposerDraft; editor?: EditorDraft }>({})
  const stopAdding = () => { drafts.current = {}; setAdding(undefined) }
  const canImport = actions?.includes("upload")
  const { page, refresh } = useSkillCatalog(skillName ? undefined : query)
  const loading = !page || page.loading
  const attach = (skill: Skill) => onUse(SkillRefSchema.parse(skill))
  const [tab, setTab] = React.useState<Tab>("all")
  const skills = page?.skills.filter(skill => tab === "all" || skill.visibility === tab) ?? []
  // The hub pages by offset, not visibility, so a filtered tab reads the rest of the catalog.
  const more = tab !== "all" && page && !page.loading && !page.error ? page.more : undefined
  React.useEffect(() => more?.(), [more])

  return <div key={skillName} className="management-panel skills-panel">
    <div className="panel-content">
      {message && <p role="status" className="management-muted">{message}</p>}
      {skillName ? <SkillPreview name={skillName} onBack={() => onPreviewChange(null)} onUse={attach} actions={actions ?? []} done={done} /> : <>
        <PanelHeader title="Skills" description="Reusable instructions for your harnesses. Type / in chat to use one.">
          <Button variant="ghost" size="icon" aria-label="Refresh skills" title="Refresh skills"
            onClick={refresh} disabled={loading}><RefreshCw className={loading ? "spinning" : undefined} /></Button>
          {actions?.includes("submissions") && <Button variant="outline" onClick={() => setSubmissions(true)}>Submissions</Button>}
          {(!actions || canImport) && <Button aria-haspopup="dialog" onClick={() => setAdding("Write")}>
            <Plus />Add skill
          </Button>}
        </PanelHeader>
        {actions && submissions && <SkillSubmissions actions={actions} done={done} close={() => setSubmissions(false)} />}
        {actions && canImport && adding && adding !== "Write" && <SkillEditor actions={actions} done={done}
          initialMode={adding} draft={drafts.current.editor} close={stopAdding}
          write={draft => { drafts.current.editor = draft; setAdding("Write") }} />}
        {adding === "Write" && <SkillComposer hubUrl={hubUrl} onCancel={stopAdding} draft={drafts.current.composer}
          importModes={canImport ? importModes : undefined}
          onImport={(mode, draft) => { drafts.current.composer = draft; setAdding(mode) }}
          onSaved={(name, pending) => done(pending ? `Submitted "${name}" for admin approval.` : `Saved "${name}".`)} />}
        <div className="management-tabs">
          <nav aria-label="Skill categories">{(Object.keys(labels) as Tab[]).map(t =>
            <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>{labels[t]}</button>)}</nav>
          <SearchField placeholder="Search skills" value={query} onChange={onQueryChange} />
        </div>
        {actions && managing && <SkillOptions skill={managing} actions={actions} done={done} close={() => setManaging(undefined)} />}
        <div className="skill-library">
          {skills.map(skill => <div className="management-row skill-row" key={skill.name}>
            <BookOpen size={19} aria-hidden />
            <div className="management-row-copy">
              <button type="button" disabled={!skill.portable} onClick={() => onPreviewChange(skill.name)}>
                {skill.name}
                {skill.visibility === "private" && <LockKeyhole size={13} aria-label="Private" />}
              </button>
              <p>{skill.portable ? skill.description : "No downloadable SKILL.md"}</p>
            </div>
            {actions?.includes("download") && <Button variant="ghost" size="sm" aria-label={`Manage ${skill.name}`}
              onClick={() => setManaging(skill)}>Manage</Button>}
            {skill.portable && <Button variant="ghost" size="sm" aria-label={`Use ${skill.name} in chat`}
              onClick={() => attach(skill)}>Use in chat</Button>}
          </div>)}
          {loading ? <p role="status">Loading skills…</p>
            : page.error ? <ErrorNotice>{page.error} <Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
            : page.more ? <Button variant="outline" onClick={page.more}>Load more</Button>
            : !skills.length && <p role="status">{query ? "No matching skills."
              : tab === "all" ? "No skills available for this account." : `No ${tab} skills.`}</p>}
        </div>
      </>}
    </div>
  </div>
}

function SkillPreview({ name, onBack, onUse, actions, done }: { actions: string[]; done: (message: string) => void; name: string; onBack: () => void; onUse: (skill: Skill) => void }) {
  const [dialog, show] = React.useState<"edit" | "options">()
  const [detail, setDetail] = React.useState<SkillDetail>()
  const [error, setError] = React.useState("")
  const [retry, refresh] = React.useReducer(n => n + 1, 0)

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError("")
    setDetail(undefined)
    void api.skill(name, signal)
      .then(result => { if (!signal.aborted) setDetail(result) })
      .catch(err => { if (!signal.aborted) setError(errorMessage(err)) })
    return () => controller.abort()
  }, [name, retry])

  return <>
    <Button className="skill-back" variant="ghost" onClick={onBack}><ArrowLeft /> All skills</Button>
    <PanelHeader title={name} description={detail?.skill.description}>
      {detail && <Button variant="ghost" size="icon" aria-label="Refresh skill" title="Refresh skill" onClick={refresh}><RefreshCw /></Button>}
      {actions.includes("download") && <Button variant="outline" disabled={!detail} onClick={() => show("options")}>Manage</Button>}
      {actions.includes("replace_archive") && detail?.skill.updatedAt && <Button variant="outline" onClick={() => show("edit")}>Edit</Button>}
      <Button disabled={!detail} onClick={() => detail && onUse(detail.skill)}>Use in chat</Button>
    </PanelHeader>
    {detail && dialog === "edit" && <SkillEditor detail={detail} actions={actions} done={done} close={() => show(undefined)} />}
    {detail && dialog === "options" && <SkillOptions skill={detail.skill} actions={actions} done={done} close={() => show(undefined)} />}
    {detail ? <div className="skill-preview">
      <div className="skill-files">
        {detail.skill.version && <span>v{detail.skill.version.replace(/^v/, "")}</span>}
        {detail.files.map(file => <span key={file}><File size={13} />{file}</span>)}
      </div>
      <pre tabIndex={0} aria-label="SKILL.md">{detail.instructions}</pre>
    </div> : error ? <ErrorNotice>{error} <Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
      : <p role="status">Loading instructions…</p>}
  </>
}
