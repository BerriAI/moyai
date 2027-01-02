import React from "react"
import { useLocation } from "react-router"
import { ArrowUp, AtSign, BookOpen, ChevronRight, FileText, GitPullRequest, Images, LoaderCircle, Mic, Slack, Square, SquarePen, WifiOff } from "lucide-react"
import { ATTACHMENT_PROMPT, feedbackCommand } from "@moyai/shared"
import { composerCommand, findHarness } from "../composerCommands"
import type { Approval, AskedPerson, HarnessEntry, Mention, PersonMention, PullRequestRef, ReasoningEffort, Session, SessionFolder, SessionProfile, SessionProfiles, SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ArtifactViewer } from "./Artifacts"
import { ComputerPanel } from "./ComputerPanel"
import { WorkspacePanel } from "./WorkspacePanel"
import { DetailsLink, noDetailRows, SessionDetails, sessionDetailRows, SessionToggles } from "./SessionDetails"
import "./artifact-panel.css"
import { tabFromHash, tabKey, workspaceTab, type ArtifactTab } from "./artifactTabs"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import type { MessageFiles } from "../v2-api"
import { useComposerUploads } from "./ComposerUploads"
import { SearchSelect } from "./SearchSelect"
import { SetupPicker } from "./SetupPicker"
import { SidePanelSplitter, useSidePanelWidth } from "./SidePanelSplitter"
import { SessionStatus } from "./SessionStatus"
import { lastSentSeq, lastUserPrompt, unrecordedSends, withPendingSends, type SessionTimeline } from "./sessionTimeline"
import "./pull-request.css"
import { reviewablePullRequests } from "./pullRequestState"
import { SessionMediaButton, SessionMediaPanel } from "./SessionMedia"
import { sessionSidePanel, type SessionSidePanelProps } from "./sessionSidePanel"
import { SessionGoal } from "./SessionGoal"
import { SlackSessions } from "./SlackThread"
import { SlackAccess } from "./SlackAccount"
import { useChatSharing } from "./ChatSurfaceAccount"
import type { PromptEditor } from "./PromptInput"
import { useComputer } from "./useComputer"
import { SpeechMissing, type Speech } from "./Speech"
import { TalkButton, TalkControls, TalkStage, type Talk } from "./Talk"
import { useTalkInvite } from "./TalkInvite"
import { DictationBar, useDictation } from "./Dictation"
import "./session.css"
import "./markdown.css"
import "../home.css"
import type { ModelItem, StreamState } from "../v2-api"
import { acceptsSubmission, composerBlocked, composerControls, queueRefusalHint, reconcileQueueRefusal, submissionRefusal, submissionRefusalVisible, type QueueRefusal } from "./composerState"
import { draftAwaitingModels } from "../modelSelection"
import { HomeBots } from "./BotsPanel"
import { botExamples } from "./botExamples"
import { returningFromSlack } from "./BotSlack"
import { botSessions } from "./SessionHistory"
import { BotChatControls, BotChatSurface, useBotChatView } from "./BotChat"
import { useApprovalTarget } from "./useApprovalTarget"
import { BotAvatar } from "./BotAvatar"
import type { ComposerDraft } from "./composerDraft"
import { GitHubSessionAccess } from "./GitHubAccess"
import { IncognitoBadge, IncognitoControls, IncognitoIntro, type IncognitoMode } from "./Incognito"
import { ComposerBots, ComposerMenu } from "./ComposerMenu"
import { HomeActivity } from "./HomeActivity"
import { usePhone } from "../phone"
import { timing } from "../timing"
import { loadMarkdown } from "./LazyMarkdown"
import { lazyChunk } from "../lazyChunk"
import { withLatestHandlers } from "../latestHandlers"

type PromptInputComponent = typeof import("./PromptInput").default
let promptInput: PromptInputComponent | undefined
let promptInputLoad: Promise<PromptInputComponent> | undefined

/** Fetches the mention editor, a chunk of its own. A failed fetch is tried again by the next caller. */
function loadPromptInput() {
  return promptInputLoad ??= import("./PromptInput").then(module => promptInput = module.default).catch(error => {
    promptInputLoad = undefined
    throw error
  })
}

/** Starts the fetch before a composer needs it, so a session that is still loading opens with its editor in place. */
export function preloadPromptInput() {
  return loadPromptInput().then(() => {}, () => {})
}

/** The mention editor, with the plain box in its place while its chunk is on the way. It is not suspended: a Suspense
    retry ranks below the transitions that draw a long transcript's history, so the editor arrived only when they ended. */
function MentionInput({ plain, hold, ...props }: React.ComponentProps<PromptInputComponent> & {
  plain: React.ReactNode
  /** Keeps the plain box while it must not be taken away, as in the middle of an IME composition. */
  hold: boolean
}) {
  const [Input, setInput] = React.useState(() => promptInput)
  const [failure, setFailure] = React.useState<{ error: unknown }>()
  React.useEffect(() => {
    if (Input) return
    let current = true
    loadPromptInput().then(loaded => { if (current) setInput(() => loaded) }, error => { if (current) setFailure({ error }) })
    return () => { current = false }
  }, [Input])
  // The page's error boundary reloads once when a chunk of an older deploy is gone.
  if (failure) throw failure.error
  return Input && !hold ? <Input {...props} /> : plain
}

// The transcript and the Markdown it draws. Home needs neither, so they load when a session is first chosen.
const Transcript = lazyChunk(() => Promise.all([import("./Transcript"), loadMarkdown()]).then(([module]) => module.Transcript))
export const loadTranscript = () => Transcript.load()
export const preloadTranscriptWhenIdle = () => Transcript.preloadWhenIdle()
// These panels draw Markdown too and open on request.
const ArtifactPanel = lazyChunk(() => import("./ArtifactPanel").then(module => module.ArtifactPanel))
const PullRequestPanel = lazyChunk(() => import("./PullRequestPanel").then(module => module.PullRequestPanel))

/** The form being written in. A phone composer rests on one line until it is tapped, and again after a tap elsewhere.
    Focus alone can't decide: iOS moves it away as soon as a button in the composer is tapped. */
function useComposing() {
  const [form, setForm] = React.useState<HTMLFormElement | null>(null)
  React.useEffect(() => {
    if (!form) return
    const leave = (event: PointerEvent) => {
      if (event.target instanceof Element && !form.contains(event.target)
        && !event.target.closest("[data-radix-popper-content-wrapper], [role=dialog]")) setForm(null)
    }
    document.addEventListener("pointerdown", leave)
    return () => document.removeEventListener("pointerdown", leave)
  }, [form])
  return [form, setForm] as const
}

// Typing or opening a panel redraws this view. The conversation is most of the page, so it redraws only when its own data changes.
const Conversation = withLatestHandlers(Transcript)

interface SessionViewProps {
  session: Session | null
  /** This session's unsent message, kept while the person looks elsewhere. */
  composerDraft: ComposerDraft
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
  incognito?: IncognitoMode
  onChangeIncognito?: (incognito?: IncognitoMode) => void
  queued?: boolean
  /** The active or queued run a refusal would be issued against, from activeOrQueuedRunId. */
  activeRunId?: string | null
  queuesFollowUps?: boolean
  yoloAllowed?: boolean
  /** The voice call for this page, when this session can be spoken with. */
  talk?: Talk
  /** The signed-in person, so what they closed for this visit is not closed for the next person in this tab. */
  accountId?: string
  /** Whether the gateway serves each kind of speech. Undefined until known, and then the control stays hidden. */
  speech?: Speech
  /** This person may change the gateway's settings, including the speech models. */
  canManageGateway?: boolean
  followUpRuns?: Array<{ id: string }>
  runningRunId?: string
  compactionStartedAt?: string
  streamState?: StreamState
  onReconnectStream?: () => void
  onSelectSession: (id: string, approvalId?: string) => void
  initialApprovalId?: string
  /** The comment a notification was about. The conversation opens on it. */
  openOn?: { seq: number }
  /** Who was asked into this session and who has answered. */
  asks?: AskedPerson[]
  /** Takes one person's invitation back. Given to the session's owner. */
  onRemoveAsk?: (userId: string) => Promise<void>
  /** Starts the reader's own session from a comment. Given to someone asked in. */
  onFork?: (seq: number, operationKey: string) => Promise<void>
  onViewBots: () => void
  onOpenAutomations?: () => void
  /** Opens the phone menu at a group of the session list. */
  onOpenMenu?: (group: string) => void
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
  /** Resolves once the server has taken the message, with the run it started or steered for it if it named one. */
  onSubmitPrompt: (prompt: string, mentions?: Mention[], uploads?: MessageFiles) => Promise<void | { runId?: string }>
  /** Sends a message that names teammates. It asks them into this session and the agent does not run. Given only
      where people can be asked in, and then the @ menu offers them beside connectors. */
  onAskPeople?: (text: string, people: PersonMention[]) => Promise<void>
  /** Starts a suggested next step as its own session, set up like this one, without leaving it. */
  onQueueSession?: (prompt: string, from: Session) => Promise<void>
  hasRuns: boolean
  onStartBacklog: (draft: NonNullable<Session["backlogDraft"]>) => Promise<void>
  onInterrupt: () => Promise<void>
  onCheckpoint: () => Promise<void>
  onSwitchHarness: (harnessId: string) => Promise<void>
  onDecideApproval: (approvalId: string, approved: boolean, always?: boolean) => Promise<void>
  onGoalChange?: (goal: Session["goal"]) => void
  onSendNow?: (activeRunId: string, queuedRunId: string) => void
  /** Everything loaded of this session's conversation is on screen. */
  onTranscriptDrawn?: (sessionId: string) => void
}

// An open file or preview stays mounted while the panel is closed, so its frame keeps its state.
function FilesPanel({ session, timeline, open, expanded, onExpand, files }: SessionSidePanelProps) {
  return <>
    {files.active && <div className="artifact-panel-slot" hidden={!open}>
      <React.Suspense fallback={null}><ArtifactPanel session={session} tabs={files.tabs} publications={files.publications} active={files.active}
        expanded={expanded} onSelect={files.onSelectTab} onAdd={files.onAddTab} onRemove={files.onRemoveTab}
        resumeDisabled={files.resumeDisabled} onExpand={() => onExpand(!expanded)} onClose={files.onClose}
        onResume={files.onResume} /></React.Suspense>
    </div>}
    {open && !files.active && <WorkspacePanel key={`files-${session.id}-${session.writerEpoch}`} session={session}
      timeline={timeline} expanded={expanded} onExpand={onExpand}
      startInFiles={files.startInFiles} onOpenFile={file => files.onSelectTab(workspaceTab(file))}
      openTabs={files.tabs} onSelectTab={files.onSelectTab}
      onClose={files.onClose} />}
  </>
}

// The built-in panels, in the order they sit in the page. They register here, not in their own
// module, because this file's import order decides the order of their stylesheets.
sessionSidePanel.register({ id: "files", available: state => state.canShowFiles, keepMounted: true, Panel: FilesPanel })
sessionSidePanel.register({
  id: "pullRequest",
  available: state => state.pullRequests.length > 0,
  Panel: ({ session, timeline, expanded, onExpand, onClose, pullRequests, pullRequest, onSelectPullRequest }) =>
    <React.Suspense fallback={null}><PullRequestPanel key={`pull-request-${session.id}`} sessionId={session.id}
      pullRequests={pullRequests} selected={pullRequest} onSelect={onSelectPullRequest} completedTurn={timeline.completedTurn}
      expanded={expanded} onExpand={onExpand} onClose={onClose} /></React.Suspense>,
})
sessionSidePanel.register({
  id: "media",
  available: state => state.hasSessionItems,
  Panel: ({ session, expanded, onExpand, onClose, media, onOpenPullRequest }) =>
    <SessionMediaPanel key={`media-${session.id}-${session.writerEpoch}`}
      media={media} session={session} onOpenPullRequest={onOpenPullRequest}
      expanded={expanded} onExpand={onExpand} onClose={onClose} />,
})

export function SessionView({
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
  incognito,
  onChangeIncognito,
  onChangeHomeFolder,
  queued = false,
  activeRunId = null,
  queuesFollowUps,
  yoloAllowed = true,
  talk: call, speech = {}, accountId,
  followUpRuns,
  runningRunId,
  compactionStartedAt,
  streamState = "open",
  onReconnectStream,
  onSelectSession,
  initialApprovalId, openOn, asks, onRemoveAsk, onFork,
  onViewBots, onOpenAutomations, onOpenMenu,
  onOpenOutcome,
  pendingSkill,
  mentionsEnabled, allowToolChoice, onOpenSlackSettings, isAdmin, canManageGateway, onOpenGatewaySettings,
  onAskPeople,
  onSkillInserted,
  onManageRepositories,
  onChangeHarness,
  onChangeModel,
  selectedEffort = null,
  onChangeEffort,
  onSubmitPrompt,
  onQueueSession,
  hasRuns,
  onStartBacklog,
  onInterrupt,
  onCheckpoint,
  onSwitchHarness,
  onDecideApproval,
  onGoalChange,
  onSendNow,
  onTranscriptDrawn,
  composerDraft,
}: SessionViewProps) {
  // A session waits for its transcript's code, so nothing below looks for a message before the conversation is drawn.
  if (session) Transcript.suspend()
  const { search } = useLocation()
  const botChat = useBotChatView(session, Boolean(queued || (session && ["running", "allocating"].includes(session.status))), mentionsEnabled)
  const approvalTarget = useApprovalTarget(session?.id, approvals, initialApprovalId)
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
  const [panel, setPanel] = React.useState<string | null>(null)
  const [panelExpanded, setPanelExpanded] = React.useState(false)
  const [tabs, setTabs] = React.useState<ArtifactTab[]>([])
  const ownRows = session && sessionDetailRows(session, sessions, computer, timeline.files)
  const rows = shared && ownRows ? { ...ownRows, pause: false } : ownRows
  const canShowFiles = Boolean(rows?.workspaceReady || rows?.changes || tabs.length)
  // A teammate's session keeps plain links: the panel reads the Git host as the session owner.
  const pullRequests = shared ? [] : reviewablePullRequests(session?.pullRequests)
  const [pullRequest, setPullRequest] = React.useState<PullRequestRef>()
  // Pausing can release the sandbox. Keep saved media, PRs and recorded edits reachable.
  const loadingMedia = Boolean(!shared && session?.sandboxId && !computer.state && (!session.botId || session.botPersonalTools))
  const hasSessionItems = loadingMedia || Boolean(computer.state?.media?.length || session?.pullRequests?.length)
  // The slot can change after this view is drawn: a plugin's panel is added when the server's list arrives, and
  // removed when an admin takes its approval back. Following the slot draws the view again each time.
  const sidePanels = React.useSyncExternalStore(sessionSidePanel.subscribe, sessionSidePanel.list)
  // The open panel comes from the session.sidePanel slot. Shared layout reads openPanel; these name the built-in ones the header toggles.
  const panelState = { canShowFiles, hasSessionItems, pullRequests }
  const panelAvailable = Boolean(panel && sidePanels.find(({ id }) => id === panel)?.available(panelState))
  const openPanel = !computer.open && panelAvailable ? panel : null
  const filesOpen = openPanel === "files"
  const mediaOpen = openPanel === "media"
  const pullRequestOpen = openPanel === "pullRequest"
  React.useEffect(() => {
    const changed = lastArtifactEvent.current !== latestEvent
    lastArtifactEvent.current = latestEvent
    if (!session || computer.open || openPanel || botChat.view === "settings") {
      setArtifact(undefined)
      return
    }
    if (changed && latest) setArtifact(latest[0])
  }, [session?.id, latestEvent, computer.open, openPanel, botChat.view])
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
  const phone = usePhone()
  // A visit that came for one comment shows the conversation, whatever was left open over it. On a phone the
  // session's details cover it too.
  const [shownFor, setShownFor] = React.useState(openOn)
  if (openOn !== shownFor) {
    setShownFor(openOn)
    if (openOn) {
      if (computer.open) computer.show(false)
      setArtifact(undefined)
      setPanel(null)
      setPanelExpanded(false)
      if (phone) setDetailsOpen(false)
    }
  }
  const [composing, setComposing] = useComposing()
  const { message: draft, submitting, error: sendError, sends } = React.useSyncExternalStore(composerDraft.subscribe, composerDraft.get)
  const prompt = draft.text
  // A failed send is kept with its draft. Other errors describe an action in this view and leave with it.
  const [actionError, setActionError] = React.useState("")
  const submissionError = actionError || sendError
  const setSubmissionError = (message: string) => {
    setActionError(message)
    composerDraft.update(() => ({ error: "" }))
  }
  /** The queue refusal from submissionRefusal, pinned to the run it described; visibility is derived each render. */
  const [refusal, setRefusal] = React.useState<QueueRefusal | null>(null)
  const editor = React.useRef<PromptEditor>(null)
  const promptRef = React.useRef<HTMLTextAreaElement>(null)
  const focusOnMount = React.useRef(Boolean(session?.isBotChat && !phone && !approvalTarget.active && !returningFromSlack(search)))
  const focusComposer = React.useCallback((input: { focus(): void } | null) => {
    if (!input || !focusOnMount.current) return
    focusOnMount.current = false
    input.focus()
  }, [])
  // The plain box is written in while the mention editor loads. When the editor takes its place, whoever was typing
  // carries on in it, at the caret or selection the box held. Both refs change in that one commit, so the claim is
  // dropped right after it: a box that only left the screen while focused, because its page was hidden, must not
  // move focus to an editor that arrives later.
  const typing = React.useRef<{ anchor: number; focus: number }>(undefined)
  // A composition in the plain box would be cut short if the editor took its place, so the editor waits for its end.
  const [composingText, setComposingText] = React.useState(false)
  const setEditor = React.useCallback((input: PromptEditor | null) => {
    editor.current = input
    if (input && typing.current) input.focus(typing.current)
    else if (botChat.view !== "settings" && !approvalTarget.active) focusComposer(input)
  }, [approvalTarget.active, botChat.view, focusComposer])
  const setPrompt = React.useCallback((input: HTMLTextAreaElement | null) => {
    if (!input && promptRef.current && promptRef.current === document.activeElement) {
      const { selectionStart: start, selectionEnd: end, selectionDirection } = promptRef.current
      typing.current = selectionDirection === "backward" ? { anchor: end, focus: start } : { anchor: start, focus: end }
      queueMicrotask(() => { typing.current = undefined })
    }
    promptRef.current = input
    if (botChat.view !== "settings" && !approvalTarget.active) focusComposer(input)
  }, [approvalTarget.active, botChat.view, focusComposer])
  // A message shows in the conversation from the tap on Send. It gives way to the recorded one when that arrives.
  const conversation = React.useMemo(() => session?.id ? withPendingSends(timeline, session.id, sends) : timeline,
    [timeline, session?.id, sends])
  React.useEffect(() => {
    // Once the server has named a message's run and the recorded message is here, there is nothing left to show for it.
    if (unrecordedSends(timeline, sends) !== sends) composerDraft.update(held => ({ sends: unrecordedSends(timeline, held.sends) }))
  }, [timeline, sends, composerDraft])
  // The transcript echoes sent messages with a delay, so remember the newest one locally too.
  const sent = React.useRef<{ sessionId?: string; text: string }>(null)
  const lastSent = (sent.current && sent.current.sessionId === session?.id ? sent.current.text : undefined)
    ?? lastUserPrompt(timeline)
  const activeStatus = session?.status === "running" || session?.status === "allocating" || session?.status === "waiting_approval"
  const isQueued = Boolean(session && queued && !activeStatus && session.status !== "checkpointing")
  const running = activeStatus || isQueued
  const desktopBusy = Boolean(computer.open || computer.state?.recording || computer.state?.controlled)
  const [busy, setBusy] = React.useState(false)
  const uploads = useComposerUploads(composerDraft)
  const message = !prompt.trim() && uploads.hasFiles ? ATTACHMENT_PROMPT : prompt
  const trimmed = message.trim()
  const leading = prompt.length - prompt.trimStart().length
  const mentions = draft.mentions.map(item => ({ ...item, start: item.start - leading }))
  const people = onAskPeople ? (draft.people ?? []).map(({ email, start }) => ({ email, start: start - leading })) : []
  // A participant can pin. The server refuses their other commands, as Slack does.
  const parsed = composerCommand(trimmed, mentions, harnesses)
  const command = shared && parsed?.action !== "pin" ? undefined : parsed
  // Commands never enqueue a turn. Keep Stop available and check agent switches separately.
  const toPeople = people.length > 0 && command === undefined && feedbackCommand(trimmed, mentions) === undefined
  // Neither does a message to teammates.
  const local = command !== undefined || feedbackCommand(trimmed, mentions) !== undefined || toPeople
  const flags = { running, busy, submitting: submitting || uploads.pending, checkpointing: session?.status === "checkpointing",
    queuesFollowUps: local || shared ? true : queuesFollowUps }
  const blocked = composerBlocked(flags)
  const controls = composerControls(message, flags)
  const awaitingModels = draftAwaitingModels(Boolean(session), modelsLoading)
  // A skill chosen for this message is put in by the mention editor. Nothing is sent until it is there.
  const awaitingSkill = mentionsEnabled && Boolean(pendingSkill)
  // Asking a teammate in needs the mention editor even where skills and connectors are not offered.
  const mentionEditor = mentionsEnabled || Boolean(onAskPeople)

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
    document.title = session ? `${session.title} · Moyai` : "New session · Moyai"
  }, [session])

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

  React.useEffect(() => {
    if (computer.open || (panel && !panelAvailable)) {
      setPanel(null)
      setPanelExpanded(false)
    }
  }, [computer.open, panel, panelAvailable])

  React.useLayoutEffect(() => {
    const input = promptRef.current
    // Home's own box keeps its four rows. Standing in for the mention editor there, it grows with its text as the
    // editor will, so a long draft does not change height when the editor arrives.
    if (!input || !(session || mentionEditor)) return
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, 240)}px`
  }, [prompt, session?.id, mentionEditor])

  // Next steps this session already started as their own sessions.
  const [startedSteps, setStartedSteps] = React.useState<string[]>([])
  // A refreshed session carries a new array with the same steps, which must not make a started step clickable again.
  const nextStepsKey = session?.nextSteps?.join("\n") ?? ""
  React.useEffect(() => setStartedSteps([]), [session?.id, nextStepsKey])
  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (awaitingModels || awaitingSkill) return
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
    composerDraft.update(() => ({ submitting: true }))
    setSubmissionError("")
    setRefusal(null)
    let undo: (() => void) | undefined
    const began = timing.submitting()
    try {
      if (toPeople && (uploads.hasFiles || mentions.length)) throw new Error("A message to a teammate carries text only, without files or tools.")
      if (local && uploads.hasFiles) throw new Error("Remove attachments before sending a command.")
      if (toPeople) {
        await onAskPeople!(trimmed, people)
        composerDraft.sent(prompt)
        return
      }
      const batch = uploads.hasFiles ? await uploads.prepare() : undefined
      if (uploads.hasFiles && !batch) return
      // A message to a session of one's own shows in the conversation and leaves the composer on the tap, without
      // waiting for the server. A command is not a message, Home has no conversation to show it in, and a teammate's
      // session answers through Slack without naming a run to know the message by.
      const key = session && !local && !shared ? crypto.randomUUID() : undefined
      if (key) {
        undo = composerDraft.send({ key, text: trimmed, mentions, at: new Date().toISOString(), after: lastSentSeq(timeline) }, prompt)
        // The composer is empty from here, so Up recalls this message and not the one before it.
        sent.current = { sessionId: session?.id, text: trimmed }
      }
      const result = await onSubmitPrompt(trimmed, mentions, batch)
      sent.current = { sessionId: session?.id, text: trimmed }
      if (key) composerDraft.settle(key, result?.runId)
      else composerDraft.sent(prompt)
    } catch (error) {
      // The words and files go back in the composer.
      undo?.()
      const message = error instanceof Error ? error.message : "Could not send your message. Please try again."
      composerDraft.update(() => ({ error: message }))
    } finally {
      timing.submitted(began)
      composerDraft.update(() => ({ submitting: false }))
    }
  }

  // The controls show as soon as the gateway has answered. Without a model they say who can add one instead of starting.
  // A call that is up keeps its controls even if a later availability check fails.
  const talk = speech.talk === undefined && !call?.on ? undefined : call
  const [missing, setMissing] = React.useState<"talk" | "dictation" | null>(null)
  const talkButton = talk && <TalkButton talk={talk} onUnavailable={speech.talk || talk.on ? undefined : () => setMissing("talk")} />
  const talkInvite = useTalkInvite(talk, speech, accountId)

  // The words always go into the composer first, after whatever is there. Stop leaves them to edit. Send then sends
  // them, and a send that fails finds them still in the composer, as a typed one would.
  const dictation = useDictation(async (text, send) => {
    setSubmissionError("")
    const { message: held, files } = composerDraft.get()
    // The mention editor holds its own text, so the words are written into it and it updates the draft.
    if (editor.current) editor.current.append(text)
    else composerDraft.setMessage({ text: held.text.trim() ? `${held.text.trimEnd()} ${text}` : text, mentions: held.mentions })
    // Sent only when typing the same words and pressing Send would have sent them. Otherwise they wait in the composer.
    if (!send || held.text.trim() || files.length || awaitingModels || awaitingSkill || !acceptsSubmission(text, flags) || composerCommand(text, [], harnesses)) {
      requestAnimationFrame(() => (editor.current ?? promptRef.current)?.focus())
      return
    }
    const written = composerDraft.get().message.text
    // Held like a typed send, so nothing else is sent until this one has landed.
    composerDraft.update(() => ({ submitting: true }))
    try {
      await onSubmitPrompt(text)
      sent.current = { sessionId: session?.id, text }
      // The words are taken out and an old attachment notice with them, as after a typed send. A file attached
      // while they were on their way stays for the next message.
      composerDraft.update(now => ({ fileError: "", ...(now.message.text === written && { message: { text: "", mentions: [] } }) }))
    } finally {
      composerDraft.update(() => ({ submitting: false }))
    }
  })
  // One microphone at a time: starting a call drops a recording.
  React.useEffect(() => {
    if (call?.on) dictation.cancel()
  }, [call?.on])

  const label = session?.askedIn ? "Reply" : session ? "Follow-up message" : "Message"
  const placeholder = !session ? "Describe a task or ask a question…"
    : session.isBotChat ? `Message ${session.title}…`
    // Someone asked in writes to the person who asked them. The agent does not read it.
    : session.askedIn && session.sharedBy ? `Reply to ${session.sharedBy}…` : "Send a follow-up message…"
  // Standing in for the mention editor, the box takes the editor's height, so nothing moves when the editor arrives.
  // It waits while a chosen skill does, since the words would be sent without the skill.
  const plain = (
    <textarea ref={setPrompt} aria-label={label} value={prompt} placeholder={placeholder} rows={session || mentionEditor ? 1 : 4}
      disabled={awaitingSkill}
      onChange={e => composerDraft.setMessage({ text: e.target.value, mentions: [] })}
      onCompositionStart={() => setComposingText(true)}
      onCompositionEnd={e => {
        // Some browsers report the composed words only after this, which would be after the box is gone. A
        // composition that changed nothing leaves the draft, and any mentions in it, as they are.
        const text = e.currentTarget.value
        if (text !== composerDraft.get().message.text) composerDraft.setMessage({ text, mentions: [] })
        setComposingText(false)
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault()
          void submit()
        } else if (e.key === "ArrowUp" && !prompt && lastSent && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          // An empty composer recalls the last sent message, like a terminal.
          e.preventDefault()
          composerDraft.setMessage({ text: lastSent, mentions: [] })
        }
      }} />
  )
  const input = mentionEditor
    ? <MentionInput plain={plain} hold={composingText} ref={setEditor} botId={session?.botId ?? undefined} value={draft} placement={session ? "top" : "bottom"} onChange={composerDraft.setMessage} onSend={() => void submit()}
        pendingSkill={pendingSkill} onInserted={onSkillInserted} label={label} placeholder={placeholder} lastSent={lastSent} people={Boolean(onAskPeople)} tools={mentionsEnabled} />
    : plain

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
    {session?.askedIn && <p className="composer-hint">Your reply goes to {session.sharedBy}. Moyai does not act on it.</p>}
    {chatDestination && <p className="composer-hint">Your new messages here{(slackDestination ? slackReplies : sharedInTeams) ? " and Moyai’s replies" : ""} also appear in {chatDestination}.</p>}
    {uploads.error && <ErrorNotice>{uploads.error}</ErrorNotice>}
    {dictation.error && <ErrorNotice>{dictation.error}</ErrorNotice>}
    {missing && !speech[missing] && <SpeechMissing kind={missing} admin={canManageGateway} onOpenSettings={onOpenGatewaySettings} onDismiss={() => setMissing(null)} />}
    {/* In a session the orb sits above the composer. On Home it is the page, and only a failed call is told here. */}
    {talk && (session || !talk.on) && <TalkStage talk={talk} size="small" />}
    {session?.goal && !shared && <SessionGoal key={session.id} goal={session.goal} sessionId={session.id} onChange={onGoalChange} />}
    {session && !running && !prompt && !shared && !uploads.hasFiles && onQueueSession && (session.nextSteps?.length ?? 0) > 0 &&
      <div className="next-steps" role="group" aria-label="Suggested next steps">
        <span>Queue next</span>
        {session.nextSteps!.map(step => startedSteps.includes(step)
          ? <span key={step} className="next-step" data-started><span>{step}</span><em>Started as a new session</em></span>
          : <span key={step} className="next-step">
            <button type="button" title="Send in this session" disabled={busy || !acceptsSubmission(step, flags)}
              onClick={() => void perform(async () => { await onSubmitPrompt(step, []) })}>{step}</button>
            {/* A new session would not ask before tools or run as this bot, so those sessions only send here. */}
            {session.permissionMode !== "ask" && !session.botId && !session.isBotChat &&
              <button type="button" aria-label={`Start "${step}" as a new session`} title="Start as a new session" disabled={busy || submitting}
                onClick={() => void perform(async () => { await onQueueSession(step, session); setStartedSteps(steps => [...steps, step]) })}><SquarePen size={13} aria-hidden /></button>}
          </span>)}
      </div>}
    <form className="composer" data-dictating={dictation.on || undefined} data-rest={phone && session && !composing && !prompt && !uploads.hasFiles && !dictation.on || undefined}
      onFocusCapture={phone ? event => { if (event.target.matches("textarea, [contenteditable]")) setComposing(event.currentTarget) } : undefined}
      onSubmit={submit} onPasteCapture={shared ? undefined : uploads.paste}>
      {dictation.on && <DictationBar dictation={dictation} />}
      {uploads.previews}
      {input}
      <div className="composer-actions">
        <div className="composer-tools">
          {!shared && (phone ? <ComposerMenu disabled={submitting} onAttach={uploads.open}
            onInsert={mentionEditor ? trigger => editor.current?.insertTrigger(trigger) : undefined} skills={mentionsEnabled}
            mention={onAskPeople && (mentionsEnabled ? "Mention a connector or teammate" : "Mention a teammate")}
            bots={!session && !incognito && <ComposerBots onOpenSession={onSelectSession} />} /> : uploads.button)}
          {!shared && uploads.input}
          {mentionEditor && !phone && <>
            {mentionsEnabled && <button type="button" aria-label="Skills" title="Skills (/)" onMouseDown={e => e.preventDefault()}
              onClick={() => editor.current?.insertTrigger("/")}><BookOpen size={16} /><span>Skills</span></button>}
            <button type="button" aria-label={!mentionsEnabled ? "People" : onAskPeople ? "Connectors and people" : "Connectors"} title={!mentionsEnabled ? "People (@)" : onAskPeople ? "Connectors and people (@)" : "Connectors (@)"} onMouseDown={e => e.preventDefault()}
              onClick={() => editor.current?.insertTrigger("@")}><AtSign size={16} /><span>{onAskPeople ? "Mention" : "Connectors"}</span></button>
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
        {talk?.on ? <TalkControls talk={talk} />
          : speech.dictation !== undefined && !shared && <button type="button" className="composer-mic" aria-label="Dictate" title="Dictate"
              disabled={submitting} onClick={speech.dictation ? dictation.start : () => setMissing("dictation")}><Mic size={17} /></button>}
        {controls.stop.visible && !shared &&
          <button type="button" className="composer-stop" aria-label="Stop task" title="Stop task" disabled={controls.stop.disabled}
            onClick={() => void perform(onInterrupt)}><Square size={15} fill="currentColor" /></button>}
        {controls.send.visible &&
          <button type="submit" className="composer-send"
            aria-label={awaitingModels ? "Loading models…" : submitting ? "Sending…" : "Send message"}
            title={awaitingModels ? "Loading models…" : "Send message (Enter)"}
            disabled={awaitingModels || awaitingSkill || controls.send.disabled}>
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
      {onChangeIncognito && <IncognitoControls mode={incognito} onChange={onChangeIncognito} />}
      {talkButton}
      {!incognito && talkInvite}
      <div className="home-content" data-talking={talk?.on || undefined}>
        {talk?.on ? <TalkStage talk={talk} size="large" /> : incognito ? <IncognitoIntro mode={incognito} /> : <h1>What are we building?</h1>}
        {phone && !incognito && <HomeActivity sessions={sessions} slack={slack} onOpen={onSelectSession} onOpenMenu={group => onOpenMenu?.(group)} />}
        <div className="home-prompt">{composer}</div>
        <div>
          <div className="session-access">
            <GitHubSessionAccess onManage={onManageRepositories} />
            {incognito !== "unpersonalized" && <SlackAccess compact allowToolChoice={allowToolChoice} onSetup={onOpenSlackSettings} />}
          </div>
          {!phone && !incognito && <HomeBots sessions={sessions} onCreate={onViewBots} onOpenSession={onSelectSession} />}
        </div>
      </div>
      {incognito && <p className="incognito-footnote">This chat is saved in your sessions. Your gateway may also log it.</p>}
    </section>
  )

  const parent = sessions.find(item => item.id === session.parentSessionId)
  const panelOpen = computer.open || openPanel !== null
  const viewerOpen = Boolean(artifact && !panelOpen)
  const media = computer.state?.media ?? []
  const otherPullRequests = (session.pullRequests?.length ?? 0) - pullRequests.length
  // Third-party panels the slot holds beyond the built-in ones. Each is opened from a row in the details card.
  const extraPanels = sidePanels.flatMap(({ id, title, available }) =>
    title && available(panelState) ? [{ id, title, onOpen: () => selectPanel(id) }] : [])
  // A session with nothing else to show still needs the card when a plugin has a panel to open.
  const detailRows = rows ?? (extraPanels.length || (phone && (latest || pullRequests.length || media.length || otherPullRequests)) ? noDetailRows : null)
  const showDetails = Boolean(detailRows && detailsOpen && !panelOpen && !artifact && botChat.view !== "settings")
  // Work the bot started runs in its own session, so say here when one is waiting for an approval.
  const awaiting = session.isBotChat && !shared ? botSessions(session.botId ?? undefined, sessions).filter(item => item.status === "waiting_approval") : []
  // Which panel sits beside the chat, so one splitter can resize it.
  const split = computer.open ? (computer.expanded ? undefined : "computer")
    : openPanel ? (panelExpanded ? undefined : "files")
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
  const isSlack = (shared && !session.askedIn) || slack.has(session.id)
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
          {(session.incognito || botChat.bot?.incognito) && <IncognitoBadge unpersonalized={session.unpersonalized} />}
          {slackChannelName && <span className="session-channel" title={`#${slackChannelName}`}>#{slackChannelName}</span>}
          {botChat.bot && !botChat.owner && <span className="bot-owner">Shared with you</span>}
          {session.sharedBy && <span className="bot-owner">Started by {session.sharedBy}</span>}
          {(phone || !running || session.status === "waiting_approval" || (computer.expanded && computer.open)) &&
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
          {session.isBotChat && session.botId && <BotChatControls model={botChat} sessionId={session.id} panelObscured={panelOpen || !!artifact || showDetails}
            onSelect={view => {
              selectPanel(null)
              setDetailsOpen(false)
              botChat.select(view)
            }} />}
          {parent && session.taskKey &&
            <Button variant="ghost" size="sm" onClick={() => onSelectSession(parent.id)}>Back to chat</Button>}
          {!phone && latest && <Button size="sm" variant={artifact ? "secondary" : "outline"} aria-expanded={!!artifact}
            title="View published pages from this session" onClick={() => {
              selectPanel(null)
              setArtifact(artifact ? undefined : latest[0])
            }}>
            <FileText /> Artifacts ({timeline.artifacts.length})
          </Button>}
          {!phone && pullRequests.length > 0 && <Button size="sm" variant={pullRequestOpen ? "secondary" : "outline"} aria-expanded={pullRequestOpen}
            title="Read this session’s pull requests" onClick={() => pullRequestOpen ? selectPanel(null) : openPullRequest(pullRequest)}>
            <GitPullRequest /> {pullRequests.length === 1 ? "Pull request" : `Pull requests (${pullRequests.length})`}
          </Button>}
          {!phone && <SessionMediaButton prCount={otherPullRequests} media={media} open={mediaOpen}
            onToggle={() => selectPanel(mediaOpen ? null : "media")} />}
          {talkButton}
          {detailRows && <SessionToggles phone={phone} rows={detailRows} details={showDetails} onDetails={toggleDetails}
            filesOpen={filesOpen} workspaceButton={workspaceButton} onWorkspace={toggleFiles}
            computer={computer} onComputer={toggleComputer} />}
        </div>
      </header>
      <div className={`workspace${showDetails ? " details-open" : ""}${computer.expanded && computer.open ? " computer-expanded" : ""}${openPanel && panelExpanded ? " files-expanded" : ""}${filesOpen && active ? " artifact-split" : ""}`}
        data-split={split} style={sideWidth === null ? undefined : { "--side-width": `${sideWidth}%` } as React.CSSProperties}>
        {split && <SidePanelSplitter width={sideWidth} onResize={setSideWidth} />}
        <div className="chat" data-talking={talk?.on || undefined} {...(shared ? {} : uploads.dropZone)}>
          {approvalTarget.handled && <div className="bot-approval-notice management-muted">
            <span role="status">This approval was already handled.</span>
            <Button variant="ghost" size="sm" onClick={approvalTarget.dismiss}>Dismiss</Button>
          </div>}
          {session.isBotChat && !conversation.items.length && !running && !approvals.length && !compactionStartedAt
            ? <div className="bot-chat-welcome">
                {botChat.bot && <BotAvatar bot={botChat.bot} />}
                <h2>{botChat.owner ? `What should ${botChat.bot!.name} do?` : `Ask ${botChat.bot?.name ?? "this bot"}`}</h2>
                {botChat.owner && !botChat.bot!.systemPrompt ? <>
                  <p>Say it like you’d tell a teammate. It sets itself up from your message.</p>
                  {!prompt && <div className="bot-starters">{botExamples.map(example => <button key={example.name} type="button"
                    onClick={() => { composerDraft.setMessage({ text: example.message, mentions: [] }); (editor.current ?? promptRef.current)?.focus() }}>{example.summary}</button>)}</div>}
                </> : botChat.bot?.description && <p>{botChat.bot.description}</p>}
              </div>
            : <Conversation key={session.id} session={session} sessions={sessions} timeline={conversation} approvals={approvals}
                harnesses={harnesses} media={computer.state?.media} running={running} queued={isQueued}
                followUpRuns={followUpRuns} activeRunId={runningRunId}
                compactionStartedAt={compactionStartedAt}
                onSelectSession={onSelectSession} onDecideApproval={onDecideApproval} onSendNow={onSendNow}
                onOpenTab={selectTab} openArtifact={artifact}
                onOpenArtifact={id => { selectPanel(null); setArtifact(id) }} bot={botChat.bot} yoloAllowed={yoloAllowed}
                onDrawn={onTranscriptDrawn && (() => onTranscriptDrawn(session.id))}
                asks={asks} onRemoveAsk={onRemoveAsk} onFork={onFork} openOn={openOn} />}
          <div className="composer-wrap">
            {backlogDraft && <section className="backlog-draft" aria-label="Saved draft">
              <div className="backlog-draft-header">
                <h2>Saved draft</h2>
                <Button type="button" size="sm" disabled={blocked || running || session.status === "archived"}
                  onClick={() => void perform(() => onStartBacklog(backlogDraft))}>Start task</Button>
              </div>
              <p>{backlogDraft.content}</p>
            </section>}
            {awaiting.map(item => <div key={item.id} className="bot-approval-notice"><span role="status">“{item.title.replace(/^\[Auto\] /, "")}” needs your approval.</span>
              <Button variant="outline" size="sm" onClick={() => onSelectSession(item.id)}>Review</Button></div>)}
            {composer}
          </div>
        </div>
        {viewerOpen && artifact &&
          <ArtifactViewer key={artifact + latestEvent} id={artifact} items={timeline.artifacts.map(([id]) => id)}
            select={setArtifact} close={() => setArtifact(undefined)} />}
        {!artifact && session.isBotChat && session.botId && (!panelOpen && !showDetails || botChat.view === "settings") && <BotChatSurface model={botChat} session={session}
          onOpenAutomations={() => onOpenAutomations?.()} onOpenOutcome={id => onOpenOutcome?.(id)} isAdmin={isAdmin} onOpenGatewaySettings={onOpenGatewaySettings} />}
        {phone && showDetails && <button type="button" className="details-shade" aria-label="Close session details" onClick={toggleDetails} />}
        {detailRows && <React.Activity mode={showDetails ? "visible" : "hidden"}>
          <SessionDetails session={session} rows={detailRows}
            panels={extraPanels}
            links={phone && (latest || pullRequests.length > 0 || media.length > 0 || otherPullRequests > 0) && <>
              {latest && <DetailsLink icon={<FileText size={16} aria-hidden />} label="Artifacts" value={timeline.artifacts.length}
                onClick={() => { selectPanel(null); setArtifact(latest[0]) }} />}
              {pullRequests.length > 0 && <DetailsLink icon={<GitPullRequest size={16} aria-hidden />} label={pullRequests.length === 1 ? "Pull request" : "Pull requests"}
                value={pullRequests.length === 1 ? `#${pullRequests[0].number}` : pullRequests.length} onClick={() => openPullRequest(pullRequest)} />}
              {(media.length > 0 || otherPullRequests > 0) && <DetailsLink icon={<Images size={16} aria-hidden />} label={media.length ? "Media" : "Other pull requests"}
                value={media.length || otherPullRequests} onClick={() => selectPanel("media")} />}
            </>} computer={computer}
            files={files} filesTruncated={filesTruncated} completedTurn={timeline.completedTurn}
            busy={busy} desktopBusy={Boolean(desktopBusy)}
            onComputer={toggleComputer} onWorkspace={toggleFiles}
            onCheckpoint={() => void perform(onCheckpoint)} onSelectSession={onSelectSession}
            onOpenPullRequest={shared ? undefined : openPullRequest} />
        </React.Activity>}
        {computer.open && <ComputerPanel key={`${session.id}:${session.writerEpoch}`} computer={computer} session={session} />}
        {sidePanels.map(({ id, keepMounted, Panel }) => (openPanel === id || keepMounted) &&
          <Panel key={id} session={session} timeline={timeline} open={openPanel === id}
            expanded={panelExpanded} onExpand={setPanelExpanded} onClose={() => selectPanel(null)}
            files={{
              tabs: displayTabs, publications: publishedTabs, active: displayTabs.find(tab => tabKey(tab) === activeTab) ?? active,
              startInFiles: openFileList.current, resumeDisabled: busy || submitting,
              onSelectTab: selectTab, onAddTab: () => { openFileList.current = true; setActiveTab(undefined) },
              onRemoveTab: tab => {
                const remaining = tabs.filter(open => tabKey(open) !== tabKey(tab))
                setTabs(remaining)
                if (activeTab === tabKey(tab)) {
                  const at = tabs.findIndex(open => tabKey(open) === activeTab)
                  const next = remaining[at] ?? remaining[at - 1]
                  if (!next) openFileList.current = true
                  setActiveTab(next && tabKey(next))
                }
              },
              onResume: tab => void perform(async () => { await onSubmitPrompt(`Restart the application for the existing preview named ${JSON.stringify(tab.name)}. Use publish_preview with the same name once it is running.`) }),
              onClose: closeFiles,
            }}
            pullRequests={pullRequests} pullRequest={pullRequest} onSelectPullRequest={setPullRequest}
            onOpenPullRequest={shared ? undefined : openPullRequest} media={computer.state?.media ?? []} />)}
      </div>
    </div>
  )
}
