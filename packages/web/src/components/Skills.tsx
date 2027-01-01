import React from "react"
import { ArrowLeft, BookOpen, File, LockKeyhole, Plus, RefreshCw } from "lucide-react"
import { SkillRefSchema, catalogAudiences, inCatalogScope, type CatalogScopeFilter, type Skill, type SkillDetail, type SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { SkillEditor, SkillOptions, SkillSubmissions } from "./SkillManagement"
import { useGatewayActions } from "./gatewayActions"
import { SkillComposer } from "./SkillComposer"
import { useSkillCatalog } from "./useSkillCatalog"
import { ScopeBadge, ScopeToolbar, useCatalogScopes } from "./CatalogScope"
import "./skills.css"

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
    setAdding(false)
    setImporting(false)
    setSubmissions(false)
    onPreviewChange(null)
    reload()
  }
  const [adding, setAdding] = React.useState(false)
  const [importing, setImporting] = React.useState(false)
  const { page, refresh } = useSkillCatalog(skillName ? undefined : query)
  const loading = !page || page.loading
  const attach = (skill: Skill) => onUse(SkillRefSchema.parse(skill))
  const scopes = useCatalogScopes()
  const [filter, setFilter] = React.useState<CatalogScopeFilter>({ scope: "all" })
  // After a failed read the last answer may be out of date, so nothing is labelled until a retry works.
  const shared = scopes.isError ? undefined : scopes.data
  const audiencesOf = (skill: Skill) => shared
    && catalogAudiences(shared, Object.hasOwn(shared.skills, skill.name) ? shared.skills[skill.name] : undefined, skill.visibility === "public")
  const visible = page?.skills.filter(skill => !shared || inCatalogScope(audiencesOf(skill), filter)) ?? []
  // Sharing can change on the gateway with the list, so one refresh reads both.
  const reload = () => { refresh(); void scopes.refetch() }

  return <div key={skillName} className="management-panel skills-panel">
    <div className="panel-content">
      {message && <p role="status" className="management-muted">{message}</p>}
      {skillName ? <SkillPreview name={skillName} onBack={() => onPreviewChange(null)} onUse={attach} actions={actions ?? []} done={done} /> : <>
        <PanelHeader title="Skills">
          <Button variant="ghost" size="icon" aria-label="Refresh skills" title="Refresh skills"
            onClick={reload} disabled={loading}><RefreshCw className={loading ? "spinning" : undefined} /></Button>
          {actions?.includes("submissions") && <Button variant="outline" onClick={() => setSubmissions(true)}>Submissions</Button>}
          {actions?.includes("upload") && <Button variant="outline" onClick={() => setImporting(true)}>Import</Button>}
          {(!actions || actions.includes("upload")) && <Button aria-haspopup="dialog" onClick={() => setAdding(true)}>
            <Plus />Add skill
          </Button>}
        </PanelHeader>
        {actions && submissions && <SkillSubmissions actions={actions} done={done} close={() => setSubmissions(false)} />}
        {actions && importing && actions.includes("upload") && <SkillEditor actions={actions} done={done} close={() => setImporting(false)} />}
        {adding && <SkillComposer hubUrl={hubUrl} onCancel={() => setAdding(false)}
          onSaved={(name, pending) => done(pending ? `Submitted "${name}" for admin approval.` : `Saved "${name}".`)} />}
        <ScopeToolbar what="skills" filter={shared ? filter : { scope: "all" }} onFilter={setFilter} ready={Boolean(shared)} partial={shared?.complete === false}
          failed={scopes.isError} retry={() => void scopes.refetch()} hint="Type / in chat to use one.">
          <SearchField placeholder="Search skills" value={query} onChange={onQueryChange} />
        </ScopeToolbar>
        {actions && managing && <SkillOptions skill={managing} actions={actions} done={done} close={() => setManaging(undefined)} />}
        <div className="skill-library">
          {visible.map(skill => <div className="management-row skill-row" key={skill.name}>
            <BookOpen size={19} aria-hidden />
            <div className="management-row-copy">
              <button type="button" disabled={!skill.portable} onClick={() => onPreviewChange(skill.name)}>
                {skill.name}
                {!audiencesOf(skill) && skill.visibility === "private" && <LockKeyhole size={13} aria-label="Private" />}
              </button>
              <p>{skill.portable ? skill.description : "No downloadable SKILL.md"}</p>
            </div>
            <ScopeBadge audiences={audiencesOf(skill)} />
            {actions?.includes("download") && <Button variant="ghost" size="sm" aria-label={`Manage ${skill.name}`}
              onClick={() => setManaging(skill)}>Manage</Button>}
            {skill.portable && <Button variant="ghost" size="sm" aria-label={`Use ${skill.name} in chat`}
              onClick={() => attach(skill)}>Use in chat</Button>}
          </div>)}
          {loading ? <p role="status">Loading skills…</p>
            : page.error ? <ErrorNotice>{page.error} <Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
            : page.more ? <Button variant="outline" onClick={page.more}>Load more</Button>
            : !visible.length && <p role="status">{query ? "No matching skills." : page.skills.length ? (shared?.complete === false ? "No skills are known to be shared this way." : "No skills are shared this way yet.") : "No skills available for this account."}</p>}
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
