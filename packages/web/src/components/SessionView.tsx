import React from "react"
import { ArrowUp, AtSign, BookOpen, ChevronRight, FileCode, FileText, GitBranch, LoaderCircle, PauseCircle, Route, Slack, Square, WifiOff } from "lucide-react"
import { ATTACHMENT_PROMPT, feedbackCommand } from "@moyai/shared"
import { composerCommand, findHarness } from "../composerCommands"
import type { Approval, HarnessEntry, Mention, Session, SessionFolder, SessionProfile, SessionProfiles, SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ArtifactViewer } from "./Artifacts"
import { ComputerButton, ComputerPanel } from "./ComputerPanel"
import { WorkspaceButton, WorkspacePanel } from "./WorkspacePanel"
import { ArtifactPanel } from "./ArtifactPanel"
import { tabFromHash, tabKey, type ArtifactTab } from "./artifactTabs"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import type { MessageFiles } from "../v2-api"
import { useComposerUploads } from "./ComposerUploads"
import { Transcript } from "./Transcript"
import { HarnessLogo } from "./HarnessLogo"
import { SearchSelect } from "./SearchSelect"
import { SessionStatus, sessionStatus } from "./SessionStatus"
import { lastUserPrompt, type SessionTimeline } from "./sessionTimeline"
import { SessionMediaButton, SessionMediaPanel } from "./SessionMedia"
import { SessionGit } from "./SessionGit"
import { SlackSessions } from "./SlackThread"
import { SlackAccess } from "./SlackAccount"
import type { PromptEditor } from "./PromptInput"
import { useComputer } from "./useComputer"
import "./session.css"
import "./markdown.css"
import "../home.css"
import type { ModelItem, StreamState } from "../v2-api"
import { acceptsSubmission, composerBlocked, composerControls, queueRefusalHint, reconcileQueueRefusal, submissionRefusal, submissionRefusalVisible, type QueueRefusal } from "./composerState"
import { draftAwaitingModels } from "../modelSelection"
import { HomeBots } from "./BotsPanel"
import { BotChatControls, BotChatSurface, useBotChatView } from "./BotChat"
import { useApprovalTarget } from "./useApprovalTarget"
import { BotAvatar } from "./BotAvatar"
import type { MessageDraft } from "./Mention"
import { GitHubSessionAccess } from "./GitHubAccess"

const PromptInput = React.lazy(() => import("./PromptInput"))

interface SessionViewProps {
  session: Session | null
  slackDestination?: string
  sessions: Session[]
  timeline: SessionTimeline
  approvals: Approval[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsLoading?: boolean
  selectedHarness: string
  selectedModel: string
  profiles?: SessionProfiles
  onApplyProfile?: (profile: SessionProfile) => Promise<void>
  homeFolders?: SessionFolder[]
  homeFolderId?: string | null
  onChangeHomeFolder?: (id: string | null) => void
  queued?: boolean
  /** The active or queued run a refusal would be issued against, from activeOrQueuedRunId. */
  activeRunId?: string | null
  queuesFollowUps?: boolean
  followUpRuns?: Array<{ id: string }>
  runningRunId?: string
  compactionStartedAt?: string
  streamState?: StreamState
  onReconnectStream?: () => void
  onSelectSession: (id: string, approvalId?: string) => void
  initialApprovalId?: string
  onViewBots: () => void
  pendingSkill?: SkillRef
  mentionsEnabled: boolean
  allowToolChoice?: boolean
  onOpenSlackSettings?: () => void
  onSkillInserted: () => void
  onManageRepositories: () => void
  onChangeHarness: (id: string) => void
  onChangeModel: (id: string) => void | Promise<void>
  onSubmitPrompt: (prompt: string, mentions?: Mention[], uploads?: MessageFiles) => Promise<void>
  hasRuns: boolean
  onStartBacklog: (draft: NonNullable<Session["backlogDraft"]>) => Promise<void>
  onInterrupt: () => Promise<void>
  onCheckpoint: () => Promise<void>
  onSwitchHarness: (harnessId: string) => Promise<void>
  onDecideApproval: (approvalId: string, approved: boolean) => Promise<void>
  onSendNow?: (activeRunId: string, queuedRunId: string) => void
}

export function SessionView({
  session,
  slackDestination,
  sessions,
  timeline,
  approvals,
  harnesses,
  models,
  modelsLoading = false,
  selectedHarness,
  selectedModel,
  profiles,
  onApplyProfile,
  homeFolders = [],
  homeFolderId,
  onChangeHomeFolder,
  queued = false,
  activeRunId = null,
  queuesFollowUps,
  followUpRuns,
  runningRunId,
  compactionStartedAt,
  streamState = "open",
  onReconnectStream,
  onSelectSession,
  initialApprovalId,
  onViewBots,
  pendingSkill,
  mentionsEnabled, allowToolChoice, onOpenSlackSettings,
  onSkillInserted,
  onManageRepositories,
  onChangeHarness,
  onChangeModel,
  onSubmitPrompt,
  hasRuns,
  onStartBacklog,
  onInterrupt,
  onCheckpoint,
  onSwitchHarness,
  onDecideApproval,
  onSendNow,
}: SessionViewProps) {
  const botChat = useBotChatView(session?.isBotChat ? session.botId ?? undefined : undefined,
    `${timeline.items.length}:${approvals.map(a => a.id + a.status).join(",")}:${sessions.length}`, mentionsEnabled)
  const approvalTarget = useApprovalTarget(session?.id, approvals, initialApprovalId, onSelectSession)
  const slack = React.useContext(SlackSessions)
  const harness = harnesses.find(h => h.id === session?.harnessId)
  // Poll computer state for every eligible session so saved media stay
  // visible after an agent switch; the desktop itself needs harness support.
  const computer = useComputer(!session?.botId || session.botPersonalTools ? session : null,
    Boolean(harness?.capabilities.supportsComputerUse))
  const [artifact, setArtifact] = React.useState<string>()
  const latest = timeline.artifacts[0]
  const latestEvent = latest?.[1]
  // SessionView is keyed by session. Only a new publish should open over chat.
  const lastArtifactEvent = React.useRef(latestEvent)
  const [mediaOpen, setMediaOpen] = React.useState(false)
  const [filesOpen, setFilesOpen] = React.useState(false)
  React.useEffect(() => {
    const changed = lastArtifactEvent.current !== latestEvent
    lastArtifactEvent.current = latestEvent
    if (!latestEvent || !session || computer.open || filesOpen || mediaOpen || botChat.view === "settings") {
      setArtifact(undefined)
      return
    }
    if (changed) setArtifact(latest[0])
  }, [session?.id, latestEvent, computer.open, filesOpen, mediaOpen, botChat.view])
  const [filesExpanded, setFilesExpanded] = React.useState(false)
  const [mediaExpanded, setMediaExpanded] = React.useState(false)
  const [tabs, setTabs] = React.useState<ArtifactTab[]>([])
  const [activeTab, setActiveTab] = React.useState<string>()
  const [chatWidth, setChatWidth] = React.useState(38)
  const panelOpener = React.useRef<HTMLElement>(null)
  const openFileList = React.useRef(false)
  const publishedTabs = React.useMemo(() => timeline.items.flatMap((item): ArtifactTab[] =>
    item.kind === "artifact" ? [{ kind: "artifact", ...item.artifact }]
      : item.kind === "preview" ? [{ kind: "preview", ...item.preview }] : []), [timeline.items])
  const active = tabs.find(tab => tabKey(tab) === activeTab)
  const latestPublications = React.useMemo(() => new Map(publishedTabs.map(tab => [tabKey(tab), tab])), [publishedTabs])
  const displayTabs = tabs.map(tab => latestPublications.get(tabKey(tab)) ?? tab)
  const selectTab = (tab: ArtifactTab, opener?: HTMLElement) => {
    if (opener) panelOpener.current = opener
    if (computer.open) computer.show(false)
    setMediaOpen(false)
    setMediaExpanded(false)
    setTabs(current => current.some(open => tabKey(open) === tabKey(tab)) ? current : [...current, tab])
    setActiveTab(tabKey(tab))
    setFilesOpen(true)
  }
  const closeFiles = () => {
    setFilesOpen(false)
    setFilesExpanded(false)
    const opener = panelOpener.current
    if (opener?.isConnected) requestAnimationFrame(() => opener.focus())
  }
  const [draft, setDraft] = React.useState<MessageDraft>({ text: "", mentions: [] })
  const prompt = draft.text
  const [submitting, setSubmitting] = React.useState(false)
  const [submissionError, setSubmissionError] = React.useState("")
  /** The queue refusal from submissionRefusal, pinned to the run it described; visibility is derived each render. */
  const [refusal, setRefusal] = React.useState<QueueRefusal | null>(null)
  const editor = React.useRef<PromptEditor>(null)
  const promptRef = React.useRef<HTMLTextAreaElement>(null)
  const focusOnMount = React.useRef(Boolean(session?.isBotChat && !approvalTarget.active && botChat.view !== "settings"))
  const focusComposer = React.useCallback((input: Pick<PromptEditor, "focus"> | null) => {
    if (!input || !focusOnMount.current) return
    focusOnMount.current = false
    input.focus()
  }, [])
  const setEditor = React.useCallback((input: PromptEditor | null) => {
    editor.current = input
    if (botChat.view !== "settings" && !approvalTarget.active) focusComposer(input)
  }, [approvalTarget.active, botChat.view, focusComposer])
  const setPrompt = React.useCallback((input: HTMLTextAreaElement | null) => {
    promptRef.current = input
    if (botChat.view !== "settings" && !approvalTarget.active) focusComposer(input)
  }, [approvalTarget.active, botChat.view, focusComposer])
  // The transcript echoes sent messages with a delay, so remember the newest one locally too.
  const sent = React.useRef<{ sessionId?: string; text: string }>(null)
  const lastSent = (sent.current && sent.current.sessionId === session?.id ? sent.current.text : undefined)
    ?? lastUserPrompt(timeline)
  const activeStatus = session?.status === "running" || session?.status === "allocating" || session?.status === "waiting_approval"
  const isQueued = Boolean(session && queued && !activeStatus && session.status !== "checkpointing")
  const running = activeStatus || isQueued
  const desktopBusy = computer.open || computer.state?.recording || computer.state?.controlled
  const [busy, setBusy] = React.useState(false)
  const uploads = useComposerUploads(submitting)
  const message = !prompt.trim() && uploads.hasFiles ? ATTACHMENT_PROMPT : prompt
  const trimmed = message.trim()
  const leading = prompt.length - prompt.trimStart().length
  const mentions = draft.mentions.map(item => ({ ...item, start: item.start - leading }))
  const command = composerCommand(trimmed, mentions, harnesses)
  // Commands never enqueue a turn. Keep Stop available and check agent switches separately.
  const local = command !== undefined || feedbackCommand(trimmed, mentions) !== undefined
  const flags = { running, busy, submitting: submitting || uploads.pending, checkpointing: session?.status === "checkpointing",
    queuesFollowUps: local ? true : queuesFollowUps }
  const blocked = composerBlocked(flags)
  const controls = composerControls(message, flags)
  const awaitingModels = draftAwaitingModels(Boolean(session), modelsLoading)

  async function perform(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setSubmissionError("")
    setRefusal(null)
    try { await action() }
    catch (err) { setSubmissionError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  React.useEffect(() => {
    document.title = session ? `${session.title} · Commit` : "New session · Commit"
  }, [session])

  React.useEffect(() => {
    setFilesOpen(false)
    setFilesExpanded(false)
    setMediaOpen(false)
    setMediaExpanded(false)
    setTabs([])
    setActiveTab(undefined)
    openFileList.current = false
    panelOpener.current = null
    if (!session?.id) return
    const openLinkedTab = () => {
      const tab = tabFromHash(window.location.hash)
      if (!tab) return
      setMediaOpen(false)
      setMediaExpanded(false)
      setTabs(current => current.some(open => tabKey(open) === tabKey(tab)) ? current : [...current, tab])
      setActiveTab(tabKey(tab))
      setFilesOpen(true)
    }
    openLinkedTab()
    window.addEventListener("hashchange", openLinkedTab)
    return () => window.removeEventListener("hashchange", openLinkedTab)
  }, [session?.id])

  // Pausing releases the sandbox. Keep the panel only if it still has PRs.
  // A writer change clears the computer state until the first poll completes.
  const loadingMedia = Boolean(session?.sandboxId && !computer.state && (!session.botId || session.botPersonalTools))
  const hasSessionItems = loadingMedia || Boolean(computer.state?.media?.length || session?.pullRequests?.length)
  React.useEffect(() => {
    if (!hasSessionItems) {
      setMediaOpen(false)
      setMediaExpanded(false)
    }
  }, [hasSessionItems])

  // The desktop, workspace and media share the side panel; the desktop takes precedence when it opens.
  React.useEffect(() => {
    if (computer.open) {
      setFilesOpen(false)
      setFilesExpanded(false)
      setMediaOpen(false)
      setMediaExpanded(false)
    }
  }, [computer.open])

  React.useLayoutEffect(() => {
    const input = promptRef.current
    if (!session || !input) return
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, 240)}px`
  }, [prompt, session?.id])

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (awaitingModels) return
    if (!acceptsSubmission(message, flags)) {
      const reason = submissionRefusal(message, flags)
      if (reason) {
        setSubmissionError("")
        setRefusal({ message: reason, runId: activeRunId })
      }
      return
    }
    if (session && command && (command.action === "model" || command.action === "agent")) {
      if (command.action === "agent" && command.harnessId && !harnesses.length) {
        setSubmissionError("The harness list is unavailable. Wait for it to load or reload the page.")
        return
      }
      const switchesAgent = command.action === "agent" && command.harnessId
        && findHarness(harnesses, command.harnessId)?.id !== selectedHarness
      if ((running || desktopBusy) && (switchesAgent || (session.isBotChat && command.modelId))) {
        setSubmissionError(desktopBusy
          ? "Close Computer before switching harnesses."
          : "Wait for the running task to finish before switching harnesses.")
        return
      }
    }
    setSubmitting(true)
    setSubmissionError("")
    setRefusal(null)
    try {
      if (local && uploads.hasFiles) throw new Error("Remove attachments before sending a command.")
      const batch = uploads.hasFiles ? await uploads.prepare() : undefined
      if (uploads.hasFiles && !batch) return
      await onSubmitPrompt(trimmed, mentions, batch)
      uploads.clear()
      sent.current = { sessionId: session?.id, text: trimmed }
      setDraft(current => current.text === prompt ? { text: "", mentions: [] } : current)
    } catch (error) {
      setSubmissionError(error instanceof Error ? error.message : "Could not send your message. Please try again.")
    } finally {
      setSubmitting(false)
    }
  }

  const label = session ? "Follow-up message" : "Message"
  const placeholder = !session ? "Describe a task or ask a question…"
    : session.isBotChat ? `Message ${session.title}…` : "Send a follow-up message…"
  const input = mentionsEnabled ? (
    <React.Suspense fallback={<textarea aria-label={label} placeholder={placeholder} disabled />}>
      <PromptInput ref={setEditor} botId={session?.botId ?? undefined} value={prompt} placement={session ? "top" : "bottom"} onChange={setDraft} onSend={() => void submit()}
        pendingSkill={pendingSkill} onInserted={onSkillInserted} label={label} placeholder={placeholder} lastSent={lastSent} />
    </React.Suspense>
  ) : (
    <textarea ref={setPrompt} aria-label={label} value={prompt} placeholder={placeholder} rows={session ? 1 : 4}
      onChange={e => setDraft({ text: e.target.value, mentions: [] })}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault()
          void submit()
        } else if (e.key === "ArrowUp" && !prompt && lastSent && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          // An empty composer recalls the last sent message, like a terminal.
          e.preventDefault()
          setDraft({ text: lastSent, mentions: [] })
        }
      }} />
  )

  const currentRefusal = reconcileQueueRefusal(refusal, activeRunId, flags)
  if (currentRefusal !== refusal) setRefusal(currentRefusal)
  const shownRefusal = currentRefusal && submissionRefusalVisible(currentRefusal, activeRunId, flags) ? currentRefusal.message : ""
  const hint = submissionError || shownRefusal ? null : queueRefusalHint(message, flags)
  const composer = <>
    {(submissionError || shownRefusal) && <ErrorNotice>{submissionError || shownRefusal}</ErrorNotice>}
    {hint && <p className="composer-hint" role="status">{hint}</p>}
    {slackDestination && <p className="composer-hint">Your new messages here also appear in {slackDestination}.</p>}
    {uploads.error && <ErrorNotice>{uploads.error}</ErrorNotice>}
    <form className="composer" onSubmit={submit} onPasteCapture={uploads.paste}>
      {uploads.previews}
      {input}
      <div className="composer-actions">
        <div className="composer-tools">
          {uploads.button}
          {mentionsEnabled && <>
            <button type="button" aria-label="Skills" title="Skills (/)" onMouseDown={e => e.preventDefault()}
              onClick={() => editor.current?.insertTrigger("/")}><BookOpen size={16} /><span>Skills</span></button>
            <button type="button" aria-label="Connectors" title="Connectors (@)" onMouseDown={e => e.preventDefault()}
              onClick={() => editor.current?.insertTrigger("@")}><AtSign size={16} /><span>Connectors</span></button>
          </>}
        </div>
        <div className="composer-selects">
          {!session && homeFolders.length > 0 && <SearchSelect compact label="Project" value={homeFolderId ?? ""}
            disabled={blocked} options={[
              { value: "", label: "No project" },
              ...homeFolders.map(folder => ({ value: folder.id, label: folder.name })),
            ]} onChange={id => onChangeHomeFolder?.(id || null)} />}
          {profiles && onApplyProfile && Object.keys(profiles).length > 0 && <SearchSelect compact label="Profile" value=""
            disabled={blocked || running || desktopBusy || modelsLoading || models.length === 0}
            title={modelsLoading ? "Loading models…" : models.length === 0 ? "No models available" : undefined}
            options={Object.entries(profiles).sort(([a], [b]) => a.localeCompare(b, "en")).map(([name, profile]) => ({
              value: name, label: name, icon: <HarnessLogo harnessId={profile.harnessId} size={15} />,
            }))} onChange={name => void perform(() => onApplyProfile(profiles[name]))} />}
          {harnesses.length > 0 && <SearchSelect compact label="Harness" value={session?.harnessId ?? selectedHarness}
            disabled={blocked || running || desktopBusy} title={desktopBusy ? "Close Computer before switching harnesses" : undefined}
            options={harnesses.map(h => ({ value: h.id, label: h.name, icon: <HarnessLogo harnessId={h.id} size={15} /> }))}
            onChange={id => session ? void perform(() => onSwitchHarness(id)) : onChangeHarness(id)} />}
          <SearchSelect compact label="Model" value={selectedModel} disabled={blocked || Boolean(session?.isBotChat && (running || desktopBusy))}
            options={models.map(m => ({ value: m.id, label: m.id,
              badge: m.isAutoRouter ? { label: "Auto router", icon: <Route size={12} aria-hidden /> } : undefined,
            }))}
            onChange={id => { if (session?.isBotChat) void perform(async () => onChangeModel(id)); else void onChangeModel(id) }} />
        </div>
        {controls.stop.visible &&
          <button type="button" className="composer-stop" aria-label="Stop task" title="Stop task" disabled={controls.stop.disabled}
            onClick={() => void perform(onInterrupt)}><Square size={15} fill="currentColor" /></button>}
        {controls.send.visible &&
          <button type="submit" className="composer-send"
            aria-label={awaitingModels ? "Loading models…" : submitting ? "Sending…" : "Send message"}
            title={awaitingModels ? "Loading models…" : "Send message (Enter)"}
            disabled={awaitingModels || controls.send.disabled}>
            {submitting || awaitingModels ? <LoaderCircle size={19} className="spinning" /> : <ArrowUp size={20} />}
          </button>}
      </div>
    </form>
  </>

  const { files, filesTruncated } = timeline
  const backlogDraft = session?.latestEventSeq === 0 && !hasRuns && timeline.items.length === 0
    ? session.backlogDraft : undefined
  if (!session) return (
    <section className="home" {...uploads.dropZone}>
      <div className="home-content">
        <h1>What are we building?</h1>
        <div className="home-prompt">{composer}</div>
        <div>
          <div className="session-access">
            <GitHubSessionAccess onManage={onManageRepositories} />
            <SlackAccess compact allowToolChoice={allowToolChoice} onSetup={onOpenSlackSettings} />
          </div>
          <HomeBots onViewAll={onViewBots} onOpenSession={onSelectSession} />
        </div>
      </div>
    </section>
  )

  const parent = sessions.find(item => item.id === session.parentSessionId)
  const childSessions = session.isBotChat ? [] : sessions
    .filter(item => item.parentSessionId === session.id)
    .sort((a, b) => (b.lastUserMessage?.at ?? b.createdAt).localeCompare(a.lastUserMessage?.at ?? a.createdAt))
  const isSlack = slack.has(session.id)
  return (
    <div className="conversation">
      <header className="topbar">
        <div className="session-heading">
          {parent && !session.taskKey && <>
            <button type="button" className="parent-crumb" title={`Open parent session: ${parent.title}`}
              onClick={() => onSelectSession(parent.id)}>{parent.title}</button>
            <ChevronRight size={13} className="crumb-separator" aria-hidden />
          </>}
          <h1 title={session.title}>
            {isSlack && <Slack size={15} aria-label="Slack" />}
            {botChat.bot?.name ?? (isSlack && !session.titleEdited ? session.title.replace(/^Slack · /, "") : session.title)}
        </h1>
          {botChat.bot && <span className="bot-owner">Owner: {botChat.bot.ownerId === session.userId ? "You" : "Another Moyai member"}</span>}
          {(!running || session.status === "waiting_approval" || (computer.expanded && computer.open)) &&
            <SessionStatus status={isQueued ? "queued" : session.status} />}
          {streamState === "reconnecting" && (
            <span className="stream-status" data-state="reconnecting" role="status">
              <LoaderCircle size={13} className="spinning" aria-hidden />
              Reconnecting…
            </span>
          )}
          {streamState === "closed" && (
            <span className="stream-status" data-state="closed" role="alert">
              <WifiOff size={13} aria-hidden />
              Disconnected
              {onReconnectStream && <button type="button" onClick={onReconnectStream}>Reconnect</button>}
            </span>
          )}
        </div>
        <div className="header-controls">
          {session.isBotChat && session.botId && <BotChatControls model={botChat} panelObscured={filesOpen || mediaOpen || computer.open || !!artifact}
            onSelect={view => {
              setArtifact(undefined)
              setFilesOpen(false)
              setFilesExpanded(false)
              setMediaOpen(false)
              setMediaExpanded(false)
              if (computer.open) computer.show(false)
              botChat.select(view)
            }} />}
          {parent && session.taskKey &&
            <Button variant="ghost" size="sm" onClick={() => onSelectSession(parent.id)}>Back to chat</Button>}
          {childSessions.length > 0 && <details key={`children-${session.id}`} className="changed-files child-sessions session-activity">
            <summary><GitBranch size={15} aria-hidden />{childSessions.length} child session{childSessions.length === 1 ? "" : "s"}</summary>
            <ul aria-label="Child sessions">
              {childSessions.map(child => <li key={child.id}>
                <button type="button" onClick={() => onSelectSession(child.id)}>
                  <span className="session-state" data-status={child.status} aria-hidden />
                  <span className="session-title">{child.title}</span>
                  <small>{sessionStatus[child.status]}</small>
                </button>
              </li>)}
            </ul>
          </details>}
          {files.length > 0 && <details key={session.id} className="changed-files session-activity">
            <summary><FileCode size={15} aria-hidden />{files.length}{filesTruncated && "+"} changed {files.length === 1 && !filesTruncated ? "file" : "files"}</summary>
            <ul aria-label="Changed files">
              {files.map(path => <li key={path}><code>{path}</code></li>)}
              {filesTruncated && <li>Additional files omitted.</li>}
            </ul>
          </details>}
          {(!session.isBotChat || session.botPersonalTools) && <SessionGit key={`git-${session.id}`} session={session}
            completedTurn={timeline.completedTurn}
            busy={busy || Boolean(desktopBusy)} />}
          {latest && <Button size="sm" variant={artifact ? "secondary" : "outline"} aria-expanded={!!artifact}
            title="View published pages from this session" onClick={() => {
              if (computer.open) computer.show(false)
              setFilesOpen(false)
              setMediaOpen(false)
              setArtifact(artifact ? undefined : latest[0])
            }}>
            <FileText /> Artifacts ({timeline.artifacts.length})
          </Button>}
          <SessionMediaButton prCount={session.pullRequests?.length ?? 0} media={computer.state?.media ?? []} open={mediaOpen}
            onToggle={() => {
              if (!mediaOpen && computer.open) computer.show(false)
              setFilesOpen(false)
              setFilesExpanded(false)
              setMediaExpanded(false)
              setMediaOpen(!mediaOpen)
            }} />
          {(!session.isBotChat || session.botPersonalTools) && <WorkspaceButton session={session} open={filesOpen}
            onToggle={opener => {
              if (!filesOpen) panelOpener.current = opener
              if (!filesOpen && computer.open) computer.show(false)
              setMediaOpen(false)
              setMediaExpanded(false)
              setFilesExpanded(false)
              setFilesOpen(!filesOpen)
            }} />}
          <ComputerButton computer={computer} />
          {session.sandboxId && session.status === "idle" &&
            <Button variant="ghost" size="sm" disabled={desktopBusy || busy}
              title={computer.open ? "Close Computer before pausing" : undefined}
              onClick={() => void perform(onCheckpoint)}>
              <PauseCircle size={15} /><span className="pause-label">Pause</span>
            </Button>}
        </div>
      </header>
      <div className={`workspace${computer.expanded && computer.open ? " computer-expanded" : ""}${(filesOpen && filesExpanded || mediaOpen && mediaExpanded) && !computer.open ? " files-expanded" : ""}${filesOpen && active && !computer.open ? " artifact-split" : ""}`}
        style={{ "--artifact-chat-width": `${chatWidth}%` } as React.CSSProperties}>
        <div className="chat" {...uploads.dropZone}>
          {approvalTarget.handled && <div className="bot-approval-notice management-muted">
            <span role="status">This approval was already handled.</span>
            <Button variant="ghost" size="sm" onClick={approvalTarget.dismiss}>Dismiss</Button>
          </div>}
          {session.isBotChat && !timeline.items.length && !running && !approvals.length && !compactionStartedAt
            ? <div className="bot-chat-welcome">
                {botChat.bot && <BotAvatar bot={botChat.bot} />}
                <h2>What should this bot take care of?</h2>
                <p>It can start separate tasks and report back here.</p>
              </div>
            : <Transcript key={session.id} session={session} sessions={sessions} timeline={timeline} approvals={approvals}
                harnesses={harnesses} media={computer.state?.media} running={running} queued={isQueued}
                followUpRuns={followUpRuns} activeRunId={runningRunId}
                compactionStartedAt={compactionStartedAt}
                onSelectSession={onSelectSession} onDecideApproval={onDecideApproval} onSendNow={onSendNow} onOpenTab={selectTab} />}
          <div className="composer-wrap">
            {backlogDraft && <section className="backlog-draft" aria-label="Backlog draft">
              <div className="backlog-draft-header">
                <h2>Backlog draft</h2>
                <Button type="button" size="sm" disabled={blocked || running || session.status === "archived"}
                  onClick={() => void perform(() => onStartBacklog(backlogDraft))}>Start task</Button>
              </div>
              <p>{backlogDraft.content}</p>
            </section>}
            {composer}
          </div>
        </div>
        {artifact && !computer.open && !filesOpen && !mediaOpen && timeline.artifacts.some(([id]) => id === artifact) &&
          <ArtifactViewer key={artifact + latestEvent} id={artifact} items={timeline.artifacts.map(([id]) => id)}
            select={setArtifact} close={() => setArtifact(undefined)} />}
        {!artifact && session.isBotChat && session.botId && (!filesOpen && !mediaOpen && !computer.open || botChat.view === "settings") && <BotChatSurface model={botChat} session={session} sessions={sessions}
          onOpenSession={onSelectSession} onReview={approvalTarget.review} />}
        {computer.open && <ComputerPanel key={session.writerEpoch} computer={computer} session={session} />}
        {filesOpen && active && !filesExpanded && !computer.open && <div className="artifact-splitter" role="separator" aria-orientation="vertical" aria-label="Resize preview panel"
          aria-valuemin={25} aria-valuemax={75} aria-valuenow={chatWidth} tabIndex={0}
          onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
            event.preventDefault()
            setChatWidth(current => event.key === "Home" ? 25 : event.key === "End" ? 75
              : Math.max(25, Math.min(75, current + (event.key === "ArrowRight" ? 2 : -2))))
          }}
          onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
          onPointerMove={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
            const bounds = event.currentTarget.parentElement?.getBoundingClientRect()
            if (bounds?.width) setChatWidth(Math.round(Math.max(25, Math.min(75, (event.clientX - bounds.left) / bounds.width * 100))))
          }} />}
        {active && <div className="artifact-panel-slot" hidden={!filesOpen || computer.open}>
          <ArtifactPanel session={session} tabs={displayTabs} publications={publishedTabs} active={displayTabs.find(tab => tabKey(tab) === activeTab) ?? active}
              expanded={filesExpanded} onSelect={selectTab} onAdd={() => { openFileList.current = true; setActiveTab(undefined) }}
              onRemove={tab => {
                const remaining = tabs.filter(open => tabKey(open) !== tabKey(tab))
                setTabs(remaining)
                if (activeTab === tabKey(tab)) {
                  const at = tabs.findIndex(open => tabKey(open) === activeTab)
                  const next = remaining[at] ?? remaining[at - 1]
                  if (!next) openFileList.current = true
                  setActiveTab(next && tabKey(next))
                }
              }}
              resumeDisabled={busy || submitting} onExpand={() => setFilesExpanded(!filesExpanded)} onClose={closeFiles}
              onResume={tab => void perform(() => onSubmitPrompt(`Restart the application for the existing preview named ${JSON.stringify(tab.name)}. Use publish_preview with the same name once it is running.`))} />
        </div>}
        {filesOpen && !active && !computer.open && <WorkspacePanel key={`files-${session.id}-${session.writerEpoch}`} session={session}
              completedTurn={timeline.completedTurn} expanded={filesExpanded} onExpand={setFilesExpanded}
              startInFiles={openFileList.current} onOpenFile={file => selectTab({ kind: "workspace", id: file, name: file.split("/").at(-1) ?? file })}
              openTabs={displayTabs} onSelectTab={selectTab}
              onClose={closeFiles} />}
        {mediaOpen && !computer.open && !filesOpen && <SessionMediaPanel key={`media-${session.id}-${session.writerEpoch}`}
          media={computer.state?.media ?? []} session={session}
          expanded={mediaExpanded} onExpand={setMediaExpanded}
          onClose={() => { setMediaOpen(false); setMediaExpanded(false) }} />}
      </div>
    </div>
  )
}
