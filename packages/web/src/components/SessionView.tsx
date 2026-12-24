import { isDotSession } from "@moyai/shared"
import { dotTitle } from "./dotTitle"
import React from "react"
import { ArrowUp, AtSign, BookOpen, ChevronRight, FileText, GitPullRequest, LoaderCircle, Slack, Square, WifiOff } from "lucide-react"
import { ATTACHMENT_PROMPT, feedbackCommand } from "@moyai/shared"
import { composerCommand, findHarness } from "../composerCommands"
import type { Approval, HarnessEntry, Mention, PullRequestRef, ReasoningEffort, Session, SessionFolder, SessionProfile, SessionProfiles, SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ArtifactViewer } from "./Artifacts"
import { ComputerPanel } from "./ComputerPanel"
import { WorkspacePanel } from "./WorkspacePanel"
import { SessionDetails, sessionDetailRows, SessionToggles } from "./SessionDetails"
import { ArtifactPanel } from "./ArtifactPanel"
import { tabFromHash, tabKey, workspaceTab, type ArtifactTab } from "./artifactTabs"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import type { MessageFiles } from "../v2-api"
import { useComposerUploads } from "./ComposerUploads"
import { Transcript } from "./Transcript"
import { SearchSelect } from "./SearchSelect"
import { SetupPicker } from "./SetupPicker"
import { SidePanelSplitter, useSidePanelWidth } from "./SidePanelSplitter"
import { SessionStatus } from "./SessionStatus"
import { lastUserPrompt, type SessionTimeline } from "./sessionTimeline"
import { PullRequestPanel } from "./PullRequestPanel"
import { reviewablePullRequests } from "./pullRequestState"
import { SessionMediaButton, SessionMediaPanel } from "./SessionMedia"
import { SessionGoal } from "./SessionGoal"
import { SlackSessions } from "./SlackThread"
import { SlackAccess } from "./SlackAccount"
import { useChatSharing } from "./ChatSurfaceAccount"
import type { PromptEditor } from "./PromptInput"
import { useComputer } from "./useComputer"
import "./session.css"
import "./markdown.css"
import "../home.css"
import { api, type ModelItem, type StreamState } from "../v2-api"
import { savePastedSecrets, vaultPaste } from "../secretPaste"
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
  accountName?: string
  slackChannelName?: string
  slackDestination?: string
  /** Moyai's replies are posted there too. */
  slackReplies?: boolean
  sessions: Session[]
  timeline: SessionTimeline
  approvals: Approval[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsLoading?: boolean
  selectedHarness: string
  selectedModel: string
  profiles?: SessionProfiles
  appliedProfileName?: string
  defaultProfileName?: string
  onApplyProfile?: (name: string, profile: SessionProfile) => Promise<void>
  onSaveProfile?: (name: string, profile: SessionProfile) => Promise<void>
  homeFolders?: SessionFolder[]
  homeFolderId?: string | null
  onChangeHomeFolder?: (id: string | null) => void
  queued?: boolean
  /** The active or queued run a refusal would be issued against, from activeOrQueuedRunId. */
  activeRunId?: string | null
  queuesFollowUps?: boolean
  yoloAllowed?: boolean
  followUpRuns?: Array<{ id: string }>
  runningRunId?: string
  compactionStartedAt?: string
  streamState?: StreamState
  onReconnectStream?: () => void
  onSelectSession: (id: string, approvalId?: string) => void
  initialApprovalId?: string
  onViewBots: () => void
  onOpenOutcome?: (id: string) => void
  pendingSkill?: SkillRef
  mentionsEnabled: boolean
  allowToolChoice?: boolean
  onOpenSlackSettings?: () => void
  isAdmin?: boolean
  onOpenGatewaySettings?: () => void
  onSkillInserted: () => void
  onManageRepositories: () => void
  onChangeHarness: (id: string) => void
  onChangeModel: (id: string) => void | Promise<void>
  selectedEffort?: ReasoningEffort | null
  onChangeEffort?: (effort: ReasoningEffort | null) => void | Promise<void>
  onSubmitPrompt: (prompt: string, mentions?: Mention[], uploads?: MessageFiles) => Promise<void>
  hasRuns: boolean
  onStartBacklog: (draft: NonNullable<Session["backlogDraft"]>) => Promise<void>
  onInterrupt: () => Promise<void>
  onCheckpoint: () => Promise<void>
  onSwitchHarness: (harnessId: string) => Promise<void>
  onDecideApproval: (approvalId: string, approved: boolean, always?: boolean) => Promise<void>
  onGoalChange?: (goal: Session["goal"]) => void
  onSendNow?: (activeRunId: string, queuedRunId: string) => void
}

export function SessionView({
  accountName,
  session,
  slackChannelName, slackDestination,
  slackReplies = false,
  sessions,
  timeline,
  approvals,
  harnesses,
  models,
  modelsLoading = false,
  selectedHarness,
  selectedModel,
  profiles,
  appliedProfileName,
  defaultProfileName,
  onApplyProfile,
  onSaveProfile,
  homeFolders = [],
  homeFolderId,
  onChangeHomeFolder,
  queued = false,
  activeRunId = null,
  queuesFollowUps,
  yoloAllowed = true,
  followUpRuns,
  runningRunId,
  compactionStartedAt,
  streamState = "open",
  onReconnectStream,
  onSelectSession,
  initialApprovalId,
  onViewBots,
  onOpenOutcome,
  pendingSkill,
  mentionsEnabled, allowToolChoice, onOpenSlackSettings, isAdmin, onOpenGatewaySettings,
  onSkillInserted,
  onManageRepositories,
  onChangeHarness,
  onChangeModel,
  selectedEffort = null,
  onChangeEffort,
  onSubmitPrompt,
  hasRuns,
  onStartBacklog,
  onInterrupt,
  onCheckpoint,
  onSwitchHarness,
  onDecideApproval,
  onGoalChange,
  onSendNow,
}: SessionViewProps) {
  const botChat = useBotChatView(session?.isBotChat ? session.botId ?? undefined : undefined,
    `${timeline.items.length}:${approvals.map(a => a.id + a.status).join(",")}:${sessions.length}`, mentionsEnabled)
  const approvalTarget = useApprovalTarget(session?.id, approvals, initialApprovalId, onSelectSession)
  const slack = React.useContext(SlackSessions)
  // Someone else's session: read it and reply through its Slack thread. Its settings and sandbox stay with the owner.
  const shared = Boolean(session?.sharedBy)
  const harness = harnesses.find(h => h.id === session?.harnessId)
  // Poll computer state for every eligible session so saved media stay
  // visible after an agent switch; the desktop itself needs harness support.
  const computer = useComputer(!shared && (!session?.botId || session.botPersonalTools) ? session : null,
    Boolean(harness?.capabilities.supportsComputerUse))
  const [artifact, setArtifact] = React.useState<string>()
  const latest = timeline.artifacts[0]
  const latestEvent = latest?.[1]
  // SessionView is keyed by session. Only a new publish should open over chat.
  const lastArtifactEvent = React.useRef(latestEvent)
  const [panel, setPanel] = React.useState<"files" | "media" | "pullRequest" | null>(null)
  const [panelExpanded, setPanelExpanded] = React.useState(false)
  const [tabs, setTabs] = React.useState<ArtifactTab[]>([])
  const ownRows = session && sessionDetailRows(session, sessions, computer, timeline.files)
  const rows = shared && ownRows ? { ...ownRows, pause: false } : ownRows
  const canShowFiles = Boolean(rows?.workspaceReady || rows?.changes || tabs.length)
  const filesOpen = !computer.open && panel === "files" && canShowFiles
  const mediaOpen = !computer.open && panel === "media"
  // A teammate's session keeps plain links: the panel reads the Git host as the session owner.
  const pullRequests = shared ? [] : reviewablePullRequests(session?.pullRequests)
  const [pullRequest, setPullRequest] = React.useState<PullRequestRef>()
  const pullRequestOpen = !computer.open && panel === "pullRequest" && pullRequests.length > 0
  React.useEffect(() => {
    const changed = lastArtifactEvent.current !== latestEvent
    lastArtifactEvent.current = latestEvent
    if (!latestEvent || !session || computer.open || filesOpen || mediaOpen || pullRequestOpen || botChat.view === "settings") {
      setArtifact(undefined)
      return
    }
    if (changed) setArtifact(latest[0])
  }, [session?.id, latestEvent, computer.open, filesOpen, mediaOpen, pullRequestOpen, botChat.view])
  const [activeTab, setActiveTab] = React.useState<string>()
  const [sideWidth, setSideWidth] = useSidePanelWidth()
  const panelOpener = React.useRef<HTMLElement>(null)
  const workspaceButton = React.useRef<HTMLButtonElement>(null)
  const openFileList = React.useRef(false)
  const publishedTabs = React.useMemo(() => timeline.items.flatMap((item): ArtifactTab[] =>
    item.kind === "artifact" ? [{ kind: "artifact", ...item.artifact }]
      : item.kind === "preview" ? [{ kind: "preview", ...item.preview }] : []), [timeline.items])
  const active = tabs.find(tab => tabKey(tab) === activeTab)
  const latestPublications = React.useMemo(() => new Map(publishedTabs.map(tab => [tabKey(tab), tab])), [publishedTabs])
  const displayTabs = tabs.map(tab => latestPublications.get(tabKey(tab)) ?? tab)
  const selectTab = (tab: ArtifactTab, opener?: HTMLElement) => {
    if (opener) panelOpener.current = opener
    if (!filesOpen) selectPanel("files")
    setTabs(current => current.some(open => tabKey(open) === tabKey(tab)) ? current : [...current, tab])
    setActiveTab(tabKey(tab))
  }
  const closeFiles = () => {
    selectPanel(null)
    const opener = panelOpener.current
    requestAnimationFrame(() => (opener?.isConnected ? opener : workspaceButton.current)?.focus())
  }
  // Bot chats open on their own side surface, so their details card starts closed.
  const [detailsOpen, setDetailsOpen] = React.useState(() =>
    !session?.isBotChat && (window.matchMedia?.("(min-width: 1180px)").matches ?? true))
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
  const desktopBusy = Boolean(computer.open || computer.state?.recording || computer.state?.controlled)
  const [busy, setBusy] = React.useState(false)
  const uploads = useComposerUploads(submitting)
  const [vaulted, setVaulted] = React.useState<{ names: string[] } | { error: string }>()
  // One paste at a time, so two pastes cannot claim the same secret name.
  const vaulting = React.useRef(Promise.resolve())
  // A pasted credential goes to the user's secrets. Only a reference to it enters the draft.
  const paste = (event: React.ClipboardEvent<HTMLElement>) => {
    const text = event.clipboardData.getData("text/plain")
    if (!vaultPaste(text).secrets.length) {
      if (!shared) uploads.paste?.(event)
      return
    }
    event.preventDefault()
    event.stopPropagation()
    vaulting.current = vaulting.current.then(async () => {
      try {
        const saved = await savePastedSecrets(text, api.secretNames, api.changeSecret)
        const input = promptRef.current
        if (editor.current) editor.current.insertText(saved.text)
        else if (input) {
          const { selectionStart, selectionEnd } = input
          setDraft(current => ({
            text: current.text.slice(0, selectionStart) + saved.text + current.text.slice(selectionEnd), mentions: [],
          }))
        }
        setVaulted({ names: saved.names })
      } catch {
        setVaulted({ error: "Could not save the pasted secret, so nothing was pasted. Try again, or add it in Settings." })
      }
    })
  }
  const message = !prompt.trim() && uploads.hasFiles ? ATTACHMENT_PROMPT : prompt
  const trimmed = message.trim()
  const leading = prompt.length - prompt.trimStart().length
  const mentions = draft.mentions.map(item => ({ ...item, start: item.start - leading }))
  // A participant can pin. The server refuses their other commands, as Slack does.
  const parsed = composerCommand(trimmed, mentions, harnesses)
  const command = shared && parsed?.action !== "pin" ? undefined : parsed
  // Commands never enqueue a turn. Keep Stop available and check agent switches separately.
  const local = command !== undefined || feedbackCommand(trimmed, mentions) !== undefined
  const flags = { running, busy, submitting: submitting || uploads.pending, checkpointing: session?.status === "checkpointing",
    queuesFollowUps: local || shared ? true : queuesFollowUps }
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
    document.title = session ? `${dotTitle(session, accountName)} · Moyai` : "New session · Moyai"
  }, [session, accountName])

  React.useEffect(() => {
    setPanel(null)
    setPanelExpanded(false)
    setTabs([])
    setActiveTab(undefined)
    openFileList.current = false
    panelOpener.current = null
    if (!session?.id) return
    const openLinkedTab = () => {
      const tab = tabFromHash(window.location.hash)
      if (!tab) return
      setPanelExpanded(false)
      setTabs(current => current.some(open => tabKey(open) === tabKey(tab)) ? current : [...current, tab])
      setActiveTab(tabKey(tab))
      setPanel("files")
    }
    openLinkedTab()
    window.addEventListener("hashchange", openLinkedTab)
    return () => window.removeEventListener("hashchange", openLinkedTab)
  }, [session?.id])

  // Pausing can release the sandbox. Keep saved media, PRs and recorded edits reachable.
  const loadingMedia = Boolean(!shared && session?.sandboxId && !computer.state && (!session.botId || session.botPersonalTools))
  const hasSessionItems = loadingMedia || Boolean(computer.state?.media?.length || session?.pullRequests?.length)
  React.useEffect(() => {
    if (computer.open || (panel === "files" && !canShowFiles) || (panel === "media" && !hasSessionItems)
      || (panel === "pullRequest" && !pullRequests.length)) {
      setPanel(null)
      setPanelExpanded(false)
    }
  }, [computer.open, panel, canShowFiles, hasSessionItems, pullRequests.length])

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
      setVaulted(undefined)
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
  const startedInTeams = timeline.items.some(item => item.kind === "message"
    && (item.event.payload.source as { kind?: string } | undefined)?.kind === "teams")
  const sharedInTeams = useChatSharing("teams", startedInTeams && !slackDestination ? session?.id : undefined)
  const chatDestination = slackDestination ?? (sharedInTeams ? "the Teams conversation" : undefined)
  const composer = <>
    {(submissionError || shownRefusal) && <ErrorNotice>{submissionError || shownRefusal}</ErrorNotice>}
    {hint && <p className="composer-hint" role="status">{hint}</p>}
    {chatDestination && <p className="composer-hint">Your new messages here{(slackDestination ? slackReplies : sharedInTeams) ? " and Moyai’s replies" : ""} also appear in {chatDestination}.</p>}
    {uploads.error && <ErrorNotice>{uploads.error}</ErrorNotice>}
    {vaulted && ("error" in vaulted ? <ErrorNotice>{vaulted.error}</ErrorNotice>
      : <p className="composer-hint" role="status">
        Saved {vaulted.names.map((name, i) => <React.Fragment key={name}>{i > 0 && ", "}<code>{name}</code></React.Fragment>)} to
        your session secrets instead of pasting {vaulted.names.length > 1 ? "them" : "it"}. Moyai reads {vaulted.names.length > 1 ? "them" : "it"} from the reference in your message.
      </p>)}
    <form className="composer" onSubmit={submit} onPasteCapture={paste}>
      {uploads.previews}
      {input}
      <div className="composer-actions">
        <div className="composer-tools">
          {!shared && uploads.button}
          {mentionsEnabled && <>
            <button type="button" aria-label="Skills" title="Skills (/)" onMouseDown={e => e.preventDefault()}
              onClick={() => editor.current?.insertTrigger("/")}><BookOpen size={16} /><span>Skills</span></button>
            <button type="button" aria-label="Connectors" title="Connectors (@)" onMouseDown={e => e.preventDefault()}
              onClick={() => editor.current?.insertTrigger("@")}><AtSign size={16} /><span>Connectors</span></button>
          </>}
        </div>
        {!shared && <div className="composer-selects">
          {!session && homeFolders.length > 0 && <SearchSelect compact label="Project" value={homeFolderId ?? ""}
            disabled={blocked} options={[
              { value: "", label: "No project" },
              ...homeFolders.map(folder => ({ value: folder.id, label: folder.name })),
            ]} onChange={id => onChangeHomeFolder?.(id || null)} />}
          <SetupPicker harnesses={harnesses} models={models} profiles={onApplyProfile && profiles} preferredProfiles={[appliedProfileName, defaultProfileName]}
            harnessId={session?.harnessId ?? selectedHarness} modelId={selectedModel}
            effort={selectedEffort} disabled={blocked} busy={busy}
            profilesDisabled={running || desktopBusy || modelsLoading || models.length === 0}
            harnessDisabled={running || desktopBusy}
            modelDisabled={Boolean(session?.isBotChat && (running || desktopBusy))}
            note={desktopBusy ? "Close Computer to switch profile or harness."
              : running ? "You can switch profile or harness when this task finishes." : undefined}
            onApplyProfile={name => perform(async () => { if (profiles) await onApplyProfile?.(name, profiles[name]) })}
            onSaveProfile={onSaveProfile && ((name, profile) => { setSubmissionError(""); return onSaveProfile(name, profile) })}
            onSaveFailed={setSubmissionError}
            onChangeHarness={id => session ? void perform(() => onSwitchHarness(id)) : onChangeHarness(id)}
            onChangeModel={id => { if (session?.isBotChat) void perform(async () => onChangeModel(id)); else void onChangeModel(id) }}
            onChangeEffort={onChangeEffort && (effort => perform(async () => onChangeEffort(effort)))} />
        </div>}
        {controls.stop.visible && !shared &&
          <button type="button" className="composer-stop" aria-label="Stop task" title="Stop task" disabled={controls.stop.disabled}
            onClick={() => void perform(onInterrupt)}><Square size={15} fill="currentColor" /></button>}
        {controls.send.visible &&
          <button type="submit" className="composer-send"
            aria-label={awaitingModels ? "Loading models…" : submitting ? "Sending…" : "Send message"}
            title={awaitingModels ? "Loading models…" : "Send message (Enter)"}
            disabled={awaitingModels || controls.send.disabled}>
            {submitting || awaitingModels ? <LoaderCircle size={16} className="spinning" /> : <ArrowUp size={16} />}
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
  const panelOpen = computer.open || filesOpen || mediaOpen || pullRequestOpen
  const viewerOpen = Boolean(artifact && !panelOpen && timeline.artifacts.some(([id]) => id === artifact))
  const showDetails = Boolean(rows && detailsOpen && !panelOpen && !artifact && botChat.view !== "settings")
  // A pull request, file or preview from the bot's work, open beside its chat.
  const botOutput = session.isBotChat && botChat.view === "results" && !artifact && !panelOpen && !showDetails ? botChat.output : undefined
  // Which panel sits beside the chat, so one splitter can resize it.
  const split = botOutput ? (panelExpanded ? undefined : "files") : computer.open ? (computer.expanded ? undefined : "computer")
    : filesOpen || mediaOpen || pullRequestOpen ? (panelExpanded ? undefined : "files")
    : viewerOpen ? "viewer" : undefined
  function selectPanel(next: typeof panel) {
    if (computer.open) computer.show(false)
    setArtifact(undefined)
    setPanelExpanded(false)
    setPanel(next)
  }
  const toggleFiles: React.MouseEventHandler<HTMLButtonElement> = event => {
    if (!filesOpen) panelOpener.current = event.currentTarget
    selectPanel(filesOpen ? null : "files")
  }
  const toggleComputer = () => computer.show(!computer.open)
  const toggleDetails = () => {
    selectPanel(null)
    setDetailsOpen(!showDetails)
  }
  const openPullRequest = (pr?: PullRequestRef) => {
    setPullRequest(pr)
    selectPanel("pullRequest")
  }
  const isSlack = shared || slack.has(session.id)
  return (
    <div className="conversation">
      <header className="topbar">
        <div className="session-heading">
          {parent && !session.taskKey && <>
            <button type="button" className="parent-crumb" title={`Open parent session: ${parent.title}`}
              onClick={() => onSelectSession(parent.id)}>{parent.title}</button>
            <ChevronRight size={13} className="crumb-separator" aria-hidden />
          </>}
          <h1 title={dotTitle(session, accountName)}>
            {isSlack && <Slack size={15} aria-label="Slack" />}
            {botChat.bot?.name ?? (isSlack && !session.titleEdited ? session.title.replace(/^Slack · /, "") : dotTitle(session, accountName))}
          </h1>
          {slackChannelName && <span className="session-channel" title={`#${slackChannelName}`}>#{slackChannelName}</span>}
          {botChat.bot && <span className="bot-owner">Owner: {botChat.bot.ownerId === session.userId ? "You" : "Another Moyai member"}</span>}
          {session.sharedBy && <span className="bot-owner">Started by {session.sharedBy}</span>}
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
          {session.isBotChat && session.botId && <BotChatControls model={botChat} panelObscured={panelOpen || !!artifact || showDetails}
            onSelect={view => {
              selectPanel(null)
              setDetailsOpen(false)
              botChat.select(view)
            }} />}
          {parent && session.taskKey &&
            <Button variant="ghost" size="sm" onClick={() => onSelectSession(parent.id)}>Back to chat</Button>}
          {latest && <Button size="sm" variant={artifact ? "secondary" : "outline"} aria-expanded={!!artifact}
            title="View published pages from this session" onClick={() => {
              selectPanel(null)
              setArtifact(artifact ? undefined : latest[0])
            }}>
            <FileText /> Artifacts ({timeline.artifacts.length})
          </Button>}
          {pullRequests.length > 0 && <Button size="sm" variant={pullRequestOpen ? "secondary" : "outline"} aria-expanded={pullRequestOpen}
            title="Read this session’s pull requests" onClick={() => pullRequestOpen ? selectPanel(null) : openPullRequest(pullRequest)}>
            <GitPullRequest /> {pullRequests.length === 1 ? "Pull request" : `Pull requests (${pullRequests.length})`}
          </Button>}
          <SessionMediaButton prCount={(session.pullRequests?.length ?? 0) - pullRequests.length} media={computer.state?.media ?? []} open={mediaOpen}
            onToggle={() => selectPanel(mediaOpen ? null : "media")} />
          {rows && <SessionToggles rows={rows} details={showDetails} onDetails={toggleDetails}
            filesOpen={filesOpen} workspaceButton={workspaceButton} onWorkspace={toggleFiles}
            computer={computer} onComputer={toggleComputer} />}
        </div>
      </header>
      <div className={`workspace${showDetails ? " details-open" : ""}${computer.expanded && computer.open ? " computer-expanded" : ""}${(filesOpen || mediaOpen || pullRequestOpen || botOutput) && panelExpanded ? " files-expanded" : ""}${filesOpen && active || botOutput?.tab ? " artifact-split" : ""}`}
        data-split={split} style={sideWidth === null ? undefined : { "--side-width": `${sideWidth}%` } as React.CSSProperties}>
        {split && <SidePanelSplitter width={sideWidth} onResize={setSideWidth} />}
        <div className="chat" {...(shared ? {} : uploads.dropZone)}>
          {isDotSession(session) && <details className="dot-guide" key={session.id} open={!timeline.items.length}>
            <summary>How dots work</summary>
            <p>Dot disables gateway logging for requests and responses. The gateway still tracks usage and spend.</p>
            <p>Dot always reopens this conversation. Other sessions can’t find it with session search.</p>
            <p>Use <strong>New session</strong> for a fresh start or <strong>All Bots</strong> for a bot with its own instructions.</p>
          </details>}
          {session.goal && !shared && <SessionGoal goal={session.goal} sessionId={session.id} onChange={onGoalChange} />}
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
                onSelectSession={onSelectSession} onDecideApproval={onDecideApproval} onSendNow={onSendNow}
                onOpenTab={selectTab} openArtifact={artifact}
                onOpenArtifact={id => { selectPanel(null); setArtifact(id) }} yoloAllowed={yoloAllowed} />}
          <div className="composer-wrap">
            {backlogDraft && <section className="backlog-draft" aria-label="Saved draft">
              <div className="backlog-draft-header">
                <h2>Saved draft</h2>
                <Button type="button" size="sm" disabled={blocked || running || session.status === "archived"}
                  onClick={() => void perform(() => onStartBacklog(backlogDraft))}>Start task</Button>
              </div>
              <p>{backlogDraft.content}</p>
            </section>}
            {composer}
          </div>
        </div>
        {viewerOpen && artifact &&
          <ArtifactViewer key={artifact + latestEvent} id={artifact} items={timeline.artifacts.map(([id]) => id)}
            select={setArtifact} close={() => setArtifact(undefined)} />}
        {!artifact && session.isBotChat && session.botId && (!panelOpen && !showDetails || botChat.view === "settings") && <BotChatSurface model={botChat} session={session} sessions={sessions}
          onOpenSession={onSelectSession} onReview={approvalTarget.review} onOpenOutcome={onOpenOutcome}
          expanded={panelExpanded} onExpand={setPanelExpanded} isAdmin={isAdmin} onOpenGatewaySettings={onOpenGatewaySettings} />}
        {rows && <React.Activity mode={showDetails ? "visible" : "hidden"}>
          <SessionDetails session={session} rows={rows} computer={computer}
            files={files} filesTruncated={filesTruncated} completedTurn={timeline.completedTurn}
            busy={busy} desktopBusy={Boolean(desktopBusy)}
            onComputer={toggleComputer} onWorkspace={toggleFiles}
            onCheckpoint={() => void perform(onCheckpoint)} onSelectSession={onSelectSession}
            onOpenPullRequest={shared ? undefined : openPullRequest} />
        </React.Activity>}
        {computer.open && <ComputerPanel key={session.writerEpoch} computer={computer} session={session} />}
        {active && <div className="artifact-panel-slot" hidden={!filesOpen}>
          <ArtifactPanel session={session} tabs={displayTabs} publications={publishedTabs} active={displayTabs.find(tab => tabKey(tab) === activeTab) ?? active}
              expanded={panelExpanded} onSelect={selectTab} onAdd={() => { openFileList.current = true; setActiveTab(undefined) }}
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
              resumeDisabled={busy || submitting} onExpand={() => setPanelExpanded(!panelExpanded)} onClose={closeFiles}
              onResume={tab => void perform(() => onSubmitPrompt(`Restart the application for the existing preview named ${JSON.stringify(tab.name)}. Use publish_preview with the same name once it is running.`))} />
        </div>}
        {filesOpen && !active && <WorkspacePanel key={`files-${session.id}-${session.writerEpoch}`} session={session}
              timeline={timeline} expanded={panelExpanded} onExpand={setPanelExpanded}
              startInFiles={openFileList.current} onOpenFile={file => selectTab(workspaceTab(file))}
              openTabs={displayTabs} onSelectTab={selectTab}
              onClose={closeFiles} />}
        {pullRequestOpen && <PullRequestPanel key={`pull-request-${session.id}`} sessionId={session.id}
          pullRequests={pullRequests} selected={pullRequest} onSelect={setPullRequest} completedTurn={timeline.completedTurn}
          expanded={panelExpanded} onExpand={setPanelExpanded} onClose={() => selectPanel(null)} />}
        {mediaOpen && <SessionMediaPanel key={`media-${session.id}-${session.writerEpoch}`}
          media={computer.state?.media ?? []} session={session} onOpenPullRequest={shared ? undefined : openPullRequest}
          expanded={panelExpanded} onExpand={setPanelExpanded} onClose={() => selectPanel(null)} />}
      </div>
    </div>
  )
}
