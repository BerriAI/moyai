import React from "react"
import { ChevronRight, GitPullRequest, Hammer, PencilLine, Wrench } from "lucide-react"
import type { Bot, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { BotAvatar } from "./BotAvatar"
import { botTemplates } from "./botTemplates"
import { ErrorNotice, Field } from "./ManagementUI"
import "./bots.css"

const presets = [
  {
    icon: Hammer, title: "Build product features", template: botTemplates.engineer,
    detail: "I can turn a ticket into a tested change.",
    area: "The dashboard and its API", output: "A tested PR with screenshots",
    question: "What should I include with each change?", firstTask: "Which feature should I build first?",
  },
  {
    icon: GitPullRequest, title: "Review pull requests", template: botTemplates.reviewer,
    detail: "I can find regressions and suggest fixes.",
    area: "Authentication and permissions", output: "Findings ranked by severity",
    question: "How should I report my findings?", firstTask: "Which pull request should I review first?",
  },
  {
    icon: Wrench, title: "Fix failing checks", template: botTemplates.ci,
    detail: "I can diagnose broken builds and flaky tests.",
    area: "The integration test suite", output: "Root cause, fix, and test results",
    question: "What should I report after a fix?", firstTask: "Which failing check should I investigate first?",
  },
]

const customSpecialty = {
  icon: PencilLine, title: "Define your own specialty", template: botTemplates.custom,
  detail: "Describe a job you’d like me to take on.",
  area: "A project, repository, or team", output: "A short summary with links",
  question: "What should I deliver each time?", firstTask: "What would you like me to work on first?",
}

const specialties = [...presets, customSpecialty]
type Specialty = typeof specialties[number]
type Setup = { bot: Bot; specialty: Specialty }

function Instructions({ bot, specialty, busy, onBack, onSave }: Setup & {
  busy: boolean
  onBack: () => void
  onSave: (patch: Pick<Bot, "description" | "systemPrompt">) => void
}) {
  const configured = !!bot.systemPrompt.trim()
  const custom = !configured && specialty === customSpecialty
  const [role, setRole] = React.useState(custom ? bot.description : "")
  const [scope, setScope] = React.useState("")
  const [result, setResult] = React.useState("")
  const selectedRole = custom ? role.trim() : specialty.title
  const description = configured ? bot.description : bot.description || selectedRole
  const systemPrompt = [
    configured ? bot.systemPrompt : specialty.template.systemPrompt,
    role.trim() && `Specialty: ${role.trim()}`,
    scope.trim() && `Focus on: ${scope.trim()}`,
    result.trim() && `Expected output: ${result.trim()}`,
  ].filter(Boolean).join("\n\n")
  const canSave = !busy && !!selectedRole && systemPrompt !== bot.systemPrompt

  return <form className="bot-setup management-form" onSubmit={event => {
    event.preventDefault()
    if (canSave) onSave({ description, systemPrompt })
  }}>
    {custom && <Field label="What job should I specialize in?">
      <input autoFocus required maxLength={240} value={role} onChange={e => setRole(e.target.value)}
        placeholder="Write customer release notes" />
    </Field>}
    <Field label="Which projects or areas should I focus on?">
      <input autoFocus={!custom} value={scope} onChange={e => setScope(e.target.value)} placeholder={specialty.area} />
    </Field>
    <Field label={specialty.question}>
      <input value={result} onChange={e => setResult(e.target.value)} placeholder={specialty.output} />
    </Field>
    {systemPrompt && <details className="management-details">
      <summary>Preview instructions</summary>
      <p className="bot-instructions-preview">{systemPrompt}</p>
    </details>}
    <footer>
      <small>These instructions guide chats, tasks, and automations for everyone who uses this bot.</small>
      <Button type="button" variant="ghost" disabled={busy} onClick={onBack}>Back</Button>
      <Button type="submit" disabled={!canSave}>{busy ? "Saving…" : "Save instructions"}</Button>
    </footer>
  </form>
}

export function BotWelcome({ session, busy, perform, focusComposer }: {
  session: Session
  busy: boolean
  perform: (action: () => Promise<void>) => Promise<void>
  focusComposer: () => void
}) {
  const [bot, setBot] = React.useState<Bot | null>()
  const [failed, setFailed] = React.useState(false)
  const [attempt, retry] = React.useReducer(n => n + 1, 0)
  const [editing, setEditing] = React.useState<Setup>()
  const [status, setStatus] = React.useState<"initial" | "skipped" | "saved">("initial")
  React.useEffect(() => {
    let active = true
    setFailed(false)
    void api.listBots().then(({ bots }) => {
      if (active) setBot(bots.find(item => item.id === session.botId) ?? null)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [session.botId, attempt])

  const owner = bot?.enabled && bot.ownerId === session.userId
  const choose = owner && !editing && !bot.systemPrompt.trim() && status === "initial"
  const ready = bot !== undefined && !editing && !choose
  const specialty = presets.find(item => bot?.systemPrompt.startsWith(item.template.systemPrompt)) ?? customSpecialty
  const showDescription = !editing && bot?.description && specialty === customSpecialty

  return <div className="transcript bot-intro" role="region" aria-label="Conversation" tabIndex={0}>
    <div className="bot-welcome">
      <div className="bot-greeting">
        {bot && <BotAvatar bot={bot} />}
        <p>Hi, I’m <strong>{bot?.name ?? session.title}</strong>.</p>
        {showDescription && <p><small>My focus</small>{bot.description}</p>}
        {choose && !bot.description && <p>I can build features, review code, or help with a job you do often.</p>}
        {choose && <p>What should I specialize in?</p>}
        {editing && <p>{editing.specialty === customSpecialty
          ? "How would you like me to work?"
          : `Let’s tailor how I ${editing.specialty.title.toLowerCase()}.`}</p>}
        {ready && <>
          {status === "saved" && <p role="status">I’ll use these instructions on every task. You can edit them in Manage bots.</p>}
          {status !== "saved" && specialty !== customSpecialty && <p>{specialty.detail}</p>}
          <p>{specialty.firstTask}</p>
        </>}
      </div>
      {failed && <ErrorNotice>
        Couldn’t load bot setup. <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
      </ErrorNotice>}
      {choose && <>
        <div className="bot-specialties">
          {specialties.map(item => <button key={item.title} onClick={() => setEditing({ bot, specialty: item })}>
            <span><item.icon size={18} /></span>
            <div><strong>{item.title}</strong><small>{item.detail}</small></div>
            <ChevronRight size={16} />
          </button>)}
        </div>
        <Button variant="ghost" size="sm" onClick={() => { setStatus("skipped"); focusComposer() }}>Skip setup</Button>
      </>}
      {editing && <Instructions {...editing} busy={busy} onBack={() => setEditing(undefined)}
        onSave={patch => void perform(async () => {
          const { bot: updated } = await api.updateBot(editing.bot, patch)
          setBot(updated)
          setStatus("saved")
          setEditing(undefined)
          window.dispatchEvent(new Event("moyai:bots-updated"))
          focusComposer()
        })} />}
      {ready && owner && status !== "saved" && <Button variant="outline" size="sm" onClick={() => {
        if (bot.systemPrompt.trim()) setEditing({ bot, specialty })
        else setStatus("initial")
      }}><PencilLine />Personalize instructions</Button>}
    </div>
  </div>
}
