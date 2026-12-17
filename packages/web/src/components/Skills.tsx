import React from "react"
import { ArrowLeft, BookOpen, ExternalLink, File, LockKeyhole, Plus, RefreshCw, Upload } from "lucide-react"
import {
  SkillName,
  SkillRefSchema,
  type Skill,
  type SkillDetail,
  type SkillPublishResult,
  type SkillRef,
  type SkillScope,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { useSkillCatalog } from "./useSkillCatalog"
import "./skills.css"

interface SkillsProps {
  onUse: (skill: SkillRef) => void
  hubUrl?: string
}

const SCOPE_OPTIONS: ReadonlyArray<{ value: SkillScope; label: string; hint: string }> = [
  { value: "personal", label: "Personal", hint: "Private to you. Publishes immediately." },
  { value: "team", label: "Team", hint: "Private to your team. Team admins publish immediately." },
  { value: "org", label: "Org", hint: "Public across the gateway. Non-admins submit for review." },
]

function scopeLabel(skill: Skill): string | null {
  if (skill.scope === "personal") return "Personal"
  if (skill.scope === "team") return "Team"
  if (skill.scope === "org") return "Org"
  return null
}

export function SkillsPanel({ onUse, hubUrl }: SkillsProps) {
  const [query, setQuery] = React.useState("")
  const [adding, setAdding] = React.useState(false)
  const [preview, setPreview] = React.useState<Skill>()
  const [notice, setNotice] = React.useState<string>("")
  const { page, refresh } = useSkillCatalog(query)
  const loading = !page || page.loading
  const attach = (skill: Skill) => onUse(SkillRefSchema.parse(skill))

  const handlePublished = (result: SkillPublishResult) => {
    setAdding(false)
    setNotice(
      result.status === "pending_review"
        ? `Submitted /${result.name} (${result.scope}) for admin review.`
        : `Published /${result.name} (${result.scope}).`,
    )
    refresh()
  }

  return <div key={preview?.name} className="management-panel skills-panel">
    <div className="panel-content">
      {preview ? <SkillPreview skill={preview} onBack={() => setPreview(undefined)} onUse={attach} /> : <>
        <PanelHeader title="Skills">
          <Button variant="ghost" size="icon" aria-label="Refresh skills" title="Refresh skills"
            onClick={refresh} disabled={loading}><RefreshCw className={loading ? "spinning" : undefined} /></Button>
          <Button aria-expanded={adding} aria-controls={adding ? "add-skill" : undefined} onClick={() => setAdding(!adding)}>
            <Plus />Add skill
          </Button>
        </PanelHeader>
        {notice && <p role="status" className="skill-notice">{notice}</p>}
        {adding && <AddSkillForm hubUrl={hubUrl} onCancel={() => setAdding(false)} onPublished={handlePublished} />}
        <div className="management-toolbar">
          <SearchField placeholder="Search skills" value={query} onChange={setQuery} />
          <span className="management-muted">Type / in chat</span>
        </div>
        <div className="skill-library">
          {page?.skills.map(skill => {
            const badge = scopeLabel(skill)
            return <div className="management-row skill-row" key={skill.name}>
              <BookOpen size={19} aria-hidden />
              <div className="management-row-copy">
                <button type="button" disabled={!skill.portable} onClick={() => setPreview(skill)}>
                  {skill.name}
                  {skill.visibility === "private" && <LockKeyhole size={13} aria-label="Private" />}
                  {badge && <span className={`skill-scope-badge skill-scope-${skill.scope}`}>{badge}</span>}
                </button>
                <p>{skill.portable ? skill.description : "No downloadable SKILL.md"}</p>
              </div>
              {skill.portable && <Button variant="ghost" size="sm" aria-label={`Use ${skill.name} in chat`}
                onClick={() => attach(skill)}>Use in chat</Button>}
            </div>
          })}
          {loading ? <p role="status">Loading skills…</p>
            : page.error ? <ErrorNotice>{page.error} <Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
            : page.more ? <Button variant="outline" onClick={page.more}>Load more</Button>
            : !page.skills.length && <p role="status">{query ? "No matching skills." : "No skills available for this account."}</p>}
        </div>
      </>}
    </div>
  </div>
}

function AddSkillForm({
  hubUrl,
  onCancel,
  onPublished,
}: {
  hubUrl?: string
  onCancel: () => void
  onPublished: (result: SkillPublishResult) => void
}) {
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [scope, setScope] = React.useState<SkillScope>("personal")
  const [teamId, setTeamId] = React.useState("")
  const [instructions, setInstructions] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState("")
  const fileRef = React.useRef<HTMLInputElement>(null)

  const activeScope = SCOPE_OPTIONS.find(option => option.value === scope) ?? SCOPE_OPTIONS[0]

  const importMarkdown = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    const text = await file.text()
    setInstructions(text)
    if (!name) {
      const nameMatch = text.match(/^name:\s*([a-z0-9-]+)\s*$/m)
      if (nameMatch?.[1]) setName(nameMatch[1])
    }
    if (!description) {
      const descMatch = text.match(/^description:\s*["']?(.+?)["']?\s*$/m)
      if (descMatch?.[1]) setDescription(descMatch[1])
    }
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError("")
    const parsedName = SkillName.safeParse(name.trim())
    if (!parsedName.success) {
      setError("Skill name must use lowercase letters, numbers, and hyphens (for example, eng-blog-post).")
      return
    }
    if (!description.trim() || !instructions.trim()) {
      setError("Description and SKILL.md instructions are required.")
      return
    }
    setSaving(true)
    try {
      const result = await api.publishSkill({
        name: parsedName.data,
        description: description.trim(),
        instructions,
        scope,
        teamId: scope === "team" && teamId.trim() ? teamId.trim() : undefined,
      })
      onPublished(result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return <section id="add-skill" className="skill-setup skill-editor">
    <form className="skill-form" onSubmit={submit}>
      <div className="skill-form-row">
        <label>
          <span>Skill name</span>
          <input
            type="text"
            value={name}
            onChange={e => setName(e.target.value.toLowerCase())}
            placeholder="eng-blog-post"
            required
          />
        </label>
        <label>
          <span>Description</span>
          <input
            type="text"
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="Write LiteLLM engineering blog posts"
            required
          />
        </label>
      </div>
      <div className="skill-scope-picker" role="radiogroup" aria-label="Skill scope">
        {SCOPE_OPTIONS.map(option => <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={scope === option.value}
          className={scope === option.value ? "skill-scope-option active" : "skill-scope-option"}
          onClick={() => setScope(option.value)}
        >
          {option.label}
        </button>)}
        <small>{activeScope.hint}</small>
      </div>
      {scope === "team" && <label className="skill-team-field">
        <span>Team ID (optional if your gateway key is already scoped to a team)</span>
        <input
          type="text"
          value={teamId}
          onChange={e => setTeamId(e.target.value)}
          placeholder="team-id"
        />
      </label>}
      <label className="skill-instructions-field">
        <div className="skill-instructions-header">
          <span>SKILL.md instructions</span>
          <input ref={fileRef} type="file" accept=".md,.txt,text/markdown" hidden onChange={importMarkdown} />
          <Button type="button" variant="ghost" size="sm" onClick={() => fileRef.current?.click()}>
            <Upload size={14} /> Import .md
          </Button>
        </div>
        <textarea
          rows={7}
          value={instructions}
          onChange={e => setInstructions(e.target.value)}
          placeholder="Write step-by-step instructions or paste a full SKILL.md..."
          required
        />
      </label>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="skill-form-actions">
        <Button type="submit" disabled={saving}>{saving ? "Publishing…" : `Publish (${activeScope.label})`}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>Cancel</Button>
        {hubUrl && <Button asChild variant="outline" className="skill-hub-link">
          <a href={hubUrl} target="_blank" rel="noreferrer">Open Skills Hub <ExternalLink /></a>
        </Button>}
      </div>
    </form>
  </section>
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
        {skill.version && <span>v{skill.version.replace(/^v/, "")}</span>}
        {skill.scope && <span className={`skill-scope-badge skill-scope-${skill.scope}`}>{scopeLabel(skill)}</span>}
        {detail.files.map(file => <span key={file}><File size={13} />{file}</span>)}
      </div>
      <pre tabIndex={0} aria-label="SKILL.md">{detail.instructions}</pre>
    </div> : error ? <ErrorNotice>{error} <Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>
      : <p role="status">Loading instructions…</p>}
  </>
}
