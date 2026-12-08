import { useEffect, useRef, useState } from "react"
import { ArrowUpRight, Bug, Clock3, Code2, Globe, ListChecks, LockKeyhole, Search, Send } from "lucide-react"
import { Button } from "@/components/ui/button"
import { SkillComposer } from "./messages/skill-composer"
import { GoalChip, goalCommandAction } from "./messages/goal"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { SpaceBackdrop } from "./space-backdrop"
import "./home.css"
import { csrfToken } from "./api"
import { AttachButton, AttachmentPreviews, useAttachments, useFileDrop, FileDropOverlay } from "./messages/attachments"
import type { GeneralPreferences } from "./settings/general-preferences"
import type { NewConversation, Session } from "./conversations/conversation-state"
import { createSession, createSessionMessage, listConnections, type ConnectionView, type Me, type NewSession } from "./generated/api"

type HomeConnection = Pick<ConnectionView, "id" | "name" | "enabled" | "shared" | "read_only">
const starters = [
  { label: "Review code", detail: "Find the edge cases", prompt: "Review my changes for bugs and improvements.", Icon: Code2 },
  { label: "Fix a bug", detail: "Trace it to the source", prompt: "Help me investigate and fix this bug: ", Icon: Bug },
  { label: "Plan a feature", detail: "Make the next change clear", prompt: "Help me plan and implement this feature: ", Icon: ListChecks },
]
export function homeSubmission(prompt: string, model: string, privateSession: boolean, attachments: string[], selected: string[], available: HomeConnection[]) {
  const connections = [...new Set(selected)].sort()
  const allowed = new Set(available.filter(row => row.enabled && (privateSession || row.shared)).map(row => row.id))
  if (connections.some(id => !allowed.has(id))) throw new Error("Account access changed. Review the selected accounts before sending.")
  const body = { prompt, model, attachments, connections }, visibility: NonNullable<NewSession["visibility"]> = privateSession ? "private" : "shared"
  return { body, visibility, signature: JSON.stringify([visibility, body]) }
}

type Harness = Me["harnesses"][number]
const HARNESS_NAMES = { codex: "Codex", claude_code: "Claude Code", opencode: "OpenCode" } satisfies Record<Harness, string>
// Each provider's own CLI where it has one; OpenCode runs every other model.
const harnessFor = (model: string): Harness => /anthropic|claude/i.test(model) ? "claude_code" : /openai|gpt/i.test(model) ? "codex" : "opencode"

export function Home({ models, defaultModel, harnesses = [], initiallyPrivate = false, individual = true, connectionVersion = "", preferences, recentSessions, recentLoading, onSearchSessions, onCreated, onStarted }: {
  models: string[]; defaultModel: string; harnesses?: Me["harnesses"]; initiallyPrivate?: boolean; individual?: boolean; connectionVersion?: string; preferences?: GeneralPreferences
  recentSessions: { key: string; title: Session["title"]; href: string }[]; recentLoading: boolean; onSearchSessions: () => void
  onCreated: () => Promise<void>; onStarted: (conversation: NewConversation) => void
}) {
  const [draft, setDraft] = useState("")
  const [model, setModel] = useState(defaultModel)
  // The agent follows the model until the person picks one; picking another model follows it again.
  const [agent, setAgent] = useState<Harness | "moyai" | null>(null)
  const harness = !harnesses.length || agent === "moyai" ? null : agent ?? harnessFor(model)
  const [privateSession, setPrivateSession] = useState(initiallyPrivate)
  const isPrivate = individual && privateSession
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [goalMode, setGoalMode] = useState(false)
  const pictures = useAttachments(setError)
  const fileDrop = useFileDrop(pictures.add, setError, busy)
  const [accountsVersion, setAccountsVersion] = useState(0)
  const [skippedScope, setSkippedScope] = useState("")
  const [catalog, setCatalog] = useState<{ scope: string; rows: HomeConnection[]; loading: boolean; error: string }>({ scope: "", rows: [], loading: false, error: "" })
  const accountScope = `${isPrivate ? "private" : "shared"}:${connectionVersion}:${accountsVersion}`
  const accounts = catalog.scope === accountScope ? catalog.rows : []
  const skipAccounts = skippedScope === accountScope
  const needsAccounts = preferences?.connection_ids != null ? preferences.connection_ids.length > 0 : true
  const selectedAccounts = skipAccounts || !needsAccounts ? [] : accounts.filter(row => preferences?.connection_ids == null || preferences.connection_ids.includes(row.id)).map(row => row.id)
  const accountsReady = !needsAccounts || skipAccounts || (catalog.scope === accountScope && !catalog.loading && !catalog.error)
  const [composerFocus, setComposerFocus] = useState(0)
  const admission = useRef<{ signature: string; session?: Session; request: string } | null>(null)
  const submitting = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    document.title = "New session · Moyai"
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (!needsAccounts) return
    const controller = new AbortController(), scope = accountScope
    setCatalog({ scope, rows: [], loading: true, error: "" })
    void listConnections({ query: { shared: !isPrivate }, signal: controller.signal }).then(({ data: rows }) => {
      if (controller.signal.aborted) return
      const eligible = rows.filter(row => row.enabled && (isPrivate || row.shared || row.kind === "mcp"))
      setCatalog({ scope, rows: eligible, loading: false, error: "" })
    }, reason => { if (!controller.signal.aborted) setCatalog({ scope, rows: [], loading: false, error: String(reason) }) })
    return () => controller.abort()
  }, [needsAccounts, accountScope, isPrivate])

  async function send(prompt = draft) {
    if (prompt.trim() === "/goal") { setGoalMode(true); setDraft(""); setComposerFocus(value => value + 1); return }
    if (goalMode && !prompt.trim()) return
    const auth = csrfToken()
    try { await submit(goalMode ? `/goal --budget none ${prompt}` : prompt) }
    catch (reason) { if (mounted.current && csrfToken() === auth) setError(String(reason)) }
  }

  async function submit(prompt: string): Promise<void> {
    const action = goalCommandAction(prompt)
    if (action && action !== "set") throw new Error("Open an existing conversation to change its goal.")
    if (submitting.current) throw new Error("A message is already being sent.")
    if (pictures.uploading) throw new Error("Wait for the attached files to finish uploading, then retry.")
    if (pictures.hasErrors) throw new Error("Retry or remove the failed attachments before sending.")
    if (!accountsReady) throw new Error(catalog.error
      ? "Connections could not be loaded. Cancel to retry connections or continue without them."
      : "Connections are still loading. Retry when they are ready.")
    if (!prompt.trim() && !pictures.files.length) throw new Error("Enter a message or attach a file.")
    submitting.current = true
    setBusy(true); setError("")
    const auth = csrfToken(), attachments = pictures.readyFiles
    const requireCurrent = () => {
      if (!mounted.current || csrfToken() !== auth) throw new Error("Your sign-in changed. Retry from the current workspace.")
    }
    try {
      const submission = homeSubmission(prompt, model, isPrivate, attachments.map(file => file.id), selectedAccounts, accounts)
      const signature = JSON.stringify([auth, submission.signature])
      if (admission.current?.signature !== signature) admission.current = { signature, request: crypto.randomUUID() }
      const attempt = admission.current
      if (!attempt.session) {
        attempt.session = (await createSession({ body: { model, harness, visibility: submission.visibility } })).data
      }
      requireCurrent()
      const { data: turn } = await createSessionMessage({ path: { session_id: attempt.session.id }, body: {
        ...submission.body, request_key: attempt.request,
      } })
      requireCurrent()
      if (!("id" in turn)) throw new Error("The request did not start a conversation.")
      onStarted({ session: attempt.session, turn, prompt, attachments })
      // Admission succeeded. A list refresh failure must not invite a second start.
      try { await onCreated() }
      catch { if (mounted.current && csrfToken() === auth) setError("Your message was sent, but the session list could not be refreshed.") }
    }
    finally { submitting.current = false; if (mounted.current) setBusy(false) }
  }

  return <section className="home file-drop-zone" {...fileDrop.handlers}>
    {fileDrop.dragging && <FileDropOverlay />}
    <SpaceBackdrop />
    <div className="home-content">
      <header className="home-header">
        <h1>What are we <span>building?</span></h1>
      </header>
      <form className="home-form" onSubmit={event => { event.preventDefault(); void send() }}>
        {error && <p className="error" role="alert">{error}</p>}
        {needsAccounts && catalog.scope === accountScope && catalog.error && !skipAccounts && <div className="home-connection-error" role="alert">
          <span className="error">{catalog.error}</span>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setAccountsVersion(value => value + 1)}>Retry connections</Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setSkippedScope(accountScope)}>Continue without connections</Button>
        </div>}
        <div className="composer home-composer">
          <AttachmentPreviews files={pictures.files} remove={busy ? undefined : pictures.remove} retry={busy ? undefined : pictures.retry} draft />
          <div className="home-editor-input"><SkillComposer focusRequest={composerFocus} value={draft} onChange={setDraft} onSend={prompt => void send(prompt)} onGoalSelect={() => { setGoalMode(true); setDraft("") }} shared={!isPrivate} disabled={busy} placeholder={goalMode ? "Describe a goal to keep pursuing…" : "Describe a change, paste an error, or ask a question…"} onPaste={pictures.paste} /></div>
          <div className="composer-actions">
            <div className="home-composer-tools">
              <AttachButton add={pictures.add} disabled={busy} compact />
              <Button type="button" variant="ghost" size="sm" className="home-privacy-toggle" aria-label="Private session" aria-pressed={isPrivate} disabled={!individual || busy}
                title={!individual ? "Private sessions require an individual sign-in." : isPrivate ? "Private · Only you. Click to share with your workspace." : "Public · Shared with your workspace. Click to make private."}
                onClick={() => { setSkippedScope(""); setPrivateSession(value => !value) }}>
                {isPrivate ? <LockKeyhole /> : <Globe />}{isPrivate ? "Private" : "Public"}
              </Button>
              {goalMode && <GoalChip disabled={busy} onRemove={() => { setGoalMode(false); setComposerFocus(value => value + 1) }} />}
            </div>
            <div className="send-actions">
              {harnesses.length > 0 && <Select value={harness ?? "moyai"} onValueChange={value => setAgent(harnesses.find(item => item === value) ?? "moyai")}><SelectTrigger aria-label="Agent"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="moyai">Moyai</SelectItem>{harnesses.map(value => <SelectItem value={value} key={value}>{HARNESS_NAMES[value]}</SelectItem>)}</SelectContent></Select>}
              <Select value={model} onValueChange={value => { setModel(value); setAgent(null) }}><SelectTrigger aria-label="Model"><SelectValue /></SelectTrigger><SelectContent>{models.map(value => <SelectItem value={value} key={value}>{value.replace(/^openai\//, "")}</SelectItem>)}</SelectContent></Select>
              <Button type="submit" size="icon" aria-label="Send message" disabled={busy || pictures.uploading || pictures.hasErrors || !accountsReady || (!draft.trim() && (goalMode || !pictures.files.length))}><Send /></Button>
            </div>
          </div>
        </div>
        <div className="home-composer-hint">
          {busy && <span role="status">Sending…</span>}
          {pictures.uploading && <span role="status">Uploading files…</span>}
          {needsAccounts && !accountsReady && !catalog.error && <span role="status">Loading connections…</span>}
          <span>Drop files or paste images · Enter to send</span>
        </div>
      </form>
      <section className="home-recent" aria-labelledby="home-recent-heading">
        <div className="home-recent-header">
          <h2 id="home-recent-heading">Recent sessions</h2>
          <Button type="button" variant="ghost" size="sm" onClick={onSearchSessions}><Search aria-hidden="true" />Search sessions</Button>
        </div>
        {recentSessions.length > 0 ? <ul>
          {recentSessions.map(row => <li key={row.key}><Button asChild variant="ghost" className="home-recent-link">
            <a href={row.href} title={row.title || "Untitled session"}><Clock3 aria-hidden="true" /><span>{row.title || "Untitled session"}</span><ArrowUpRight aria-hidden="true" /></a>
          </Button></li>)}
        </ul> : <p className="muted" role="status">{recentLoading ? "Loading recent sessions…" : "No recent sessions in this view. Search to find more."}</p>}
      </section>
      <div className="home-starters" role="group" aria-label="Start with a prompt" aria-hidden={Boolean(draft.trim())}>
        <p className="home-starters-heading">Start with a prompt</p>
        {starters.map(({ label, detail, prompt, Icon }) => <Button key={label} type="button" variant="ghost" aria-label={label} disabled={busy || Boolean(draft.trim())}
          onClick={() => {
            setDraft(prompt)
            setComposerFocus(value => value + 1)
          }}><Icon aria-hidden="true" /><span className="home-starter-label">{label}</span><span className="home-starter-detail" aria-hidden="true">{detail}</span><ArrowUpRight className="home-starter-arrow" aria-hidden="true" /></Button>)}
      </div>
    </div>
  </section>
}
