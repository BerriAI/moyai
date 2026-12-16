import React from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  Clock3,
  Layers,
  PauseCircle,
  Send,
  ShieldAlert,
  Square,
  X,
} from "lucide-react"
import type { Approval, HarnessEntry, Mention, Session, SessionEvent, SkillRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ComputerButton, ComputerPanel } from "./ComputerPanel"
import { captureLinks } from "./computerMedia"
import { useComputer } from "./useComputer"
import { SpaceBackdrop } from "../space-backdrop"
import "../home.css"
import type { ModelItem } from "../v2-api"
import { HomeBots, useDelegateTask } from "./BotsPanel"
import { MessageText, type MessageDraft } from "./Mention"
import { GitHubSessionAccess } from "./GitHubAccess"

const PromptInput = React.lazy(() => import("./PromptInput"))

function SessionSelect({ className = "", children, ...props }: React.ComponentProps<"select">) {
  return (
    <span className={`session-select ${className}`}>
      <select {...props}>{children}</select>
      <ChevronDown size={12} aria-hidden="true" />
    </span>
  )
}

interface SessionViewProps {
  session: Session | null
  sessions: Session[]
  events: SessionEvent[]
  approvals: Approval[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  selectedHarness: string
  selectedModel: string
  onSelectSession: (id: string) => void
  onViewBots: () => void
  pendingSkill?: SkillRef
  onViewSkills?: () => void
  onSkillInserted: () => void
  onManageRepositories: () => void
  onChangeHarness: (id: string) => void
  onChangeModel: (id: string) => void
  onSubmitPrompt: (prompt: string, mentions?: Mention[]) => Promise<void>
  onInterrupt: () => Promise<void>
  onCheckpoint: () => Promise<void>
  onSwitchHarness: (harnessId: string) => Promise<void>
  onDecideApproval: (approvalId: string, approved: boolean) => Promise<void>
}

export function SessionView({
  session,
  sessions,
  events,
  approvals,
  harnesses,
  models,
  selectedHarness,
  selectedModel,
  onSelectSession,
  onViewBots,
  pendingSkill,
  onViewSkills,
  onSkillInserted,
  onManageRepositories,
  onChangeHarness,
  onChangeModel,
  onSubmitPrompt,
  onInterrupt,
  onCheckpoint,
  onSwitchHarness,
  onDecideApproval,
}: SessionViewProps) {
  const harness = harnesses.find(h => h.id === session?.harnessId)
  const computer = useComputer(harness?.capabilities.supportsComputerUse && !session?.botId ? session : null)
  const [draft, setDraft] = React.useState<MessageDraft>({ text: "", mentions: [] })
  const prompt = draft.text
  const [submitting, setSubmitting] = React.useState(false)
  const [submissionError, setSubmissionError] = React.useState("")
  const endRef = React.useRef<HTMLDivElement>(null)
  const promptRef = React.useRef<HTMLTextAreaElement>(null)

  React.useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [events.length])

  React.useEffect(() => {
    document.title = session ? `${session.title} · Moyai` : "New session · Moyai"
  }, [session])

  React.useLayoutEffect(() => {
    const input = promptRef.current
    if (!session || !input) return
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, 240)}px`
  }, [prompt, session?.id])

  const skillButton = onViewSkills && (
    <Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={onViewSkills}>
      <BookOpen size={14} /> Skills
    </Button>
  )
  const delegate = useDelegateTask()
  const submit = async (e?: React.FormEvent, background = false) => {
    e?.preventDefault()
    const trimmed = prompt.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setSubmissionError("")
    try {
      if (background && session?.isBotChat && session.botId) {
        await delegate(session.botId, trimmed, session.id)
      } else {
        const leading = prompt.length - prompt.trimStart().length
        await onSubmitPrompt(trimmed, draft.mentions.map(item => ({ ...item, start: item.start - leading })))
      }
      setDraft(current => current.text === prompt ? { text: "", mentions: [] } : current)
    } catch (error) {
      setSubmissionError(error instanceof Error ? error.message : "Could not send your message. Please try again.")
    } finally {
      setSubmitting(false)
    }
  }

  const label = session ? "Follow-up message" : "Message"
  const placeholder = !session ? "Describe a change, paste an error, or ask a question…"
    : session.isBotChat ? `Message ${session.title}…` : "Send a follow-up message…"
  const input = onViewSkills ? (
    <React.Suspense fallback={<textarea aria-label={label} placeholder={placeholder} disabled />}>
      <PromptInput value={prompt} onChange={setDraft} onSend={() => void submit()}
        pendingSkill={pendingSkill} onInserted={onSkillInserted} label={label} placeholder={placeholder} />
    </React.Suspense>
  ) : (
    <textarea ref={promptRef} aria-label={label} value={prompt} placeholder={placeholder} rows={session ? 1 : 4}
      onChange={e => setDraft({ text: e.target.value, mentions: [] })}
      onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault()
          void submit()
        }
      }} />
  )

  // Group streaming assistant_delta events between non-delta events
  const timeline = React.useMemo(() => {
    const items: Array<{ id: string; kind: string; text?: string; payload: Record<string, unknown> }> = []
    let streamingBuf = ""
    let streamingId = ""
    const flushStream = () => {
      if (streamingBuf) {
        items.push({ id: streamingId, kind: "assistant_stream", text: streamingBuf, payload: {} })
        streamingBuf = ""
        streamingId = ""
      }
    }
    const finished = new Set(events.filter(evt => evt.kind === "task_result").map(evt => evt.payload.taskId))
    const completedTurns = new Set(events.filter(evt => evt.kind === "assistant_message").map(evt => evt.runId))
    for (const evt of events) {
      // The final message includes text streamed on both sides of a tool call.
      if (evt.kind === "assistant_delta" && completedTurns.has(evt.runId)) continue
      if (evt.kind === "task_started" && finished.has(evt.payload.taskId)) continue
      if (evt.kind === "task_started" || evt.kind === "task_result") {
        // A child can finish in the middle of a streamed answer.
        items.push({ id: evt.id, kind: evt.kind, text: String(evt.payload.text ?? ""), payload: evt.payload })
        continue
      }
      if (evt.kind === "assistant_delta") {
        if (!streamingId) streamingId = evt.id
        streamingBuf += String(evt.payload.text ?? "")
      } else if (evt.kind === "assistant_message") {
        streamingBuf = ""
        streamingId = ""
        items.push({ id: evt.id, kind: evt.kind, text: String(evt.payload.text ?? ""), payload: evt.payload })
      } else {
        flushStream()
        items.push({
          id: evt.id,
          kind: evt.kind,
          text: String(evt.payload.text ?? evt.payload.message ?? ""),
          payload: evt.payload,
        })
      }
    }
    flushStream()
    return items
  }, [events])

  if (!session) {
    const recent = sessions.slice(0, 5)
    return (
      <section className="home">
        <SpaceBackdrop />
        <div className="home-content">
          <header className="home-header">
            <h1>
              What are we <span>building?</span>
            </h1>
          </header>

          {submissionError && <p className="home-connection-error" role="alert">{submissionError}</p>}
          <form className="home-form" onSubmit={submit}>
            <div className="composer home-composer">
              {input}
              <div className="composer-actions">
                <div className="home-composer-tools"><GitHubSessionAccess onManage={onManageRepositories} />{skillButton}</div>
                <div className="send-actions">
                  {harnesses.length > 0 && (
                    <SessionSelect
                      aria-label="Agent"
                      value={selectedHarness}
                      onChange={(e) => onChangeHarness(e.target.value)}
                      className="session-select-agent"
                    >
                      {harnesses.map((h) => (
                        <option key={h.id} value={h.id} className="bg-background text-foreground">
                          {h.name}
                        </option>
                      ))}
                    </SessionSelect>
                  )}
                  <SessionSelect
                    aria-label="Model"
                    value={selectedModel}
                    onChange={(e) => onChangeModel(e.target.value)}
                    className="session-select-model"
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id} className="bg-background text-foreground">
                        {m.id}
                      </option>
                    ))}
                  </SessionSelect>
                  <Button
                    type="submit"
                    size="icon"
                    aria-label="Send message"
                    disabled={submitting || !prompt.trim()}
                  >
                    <Send size={15} />
                  </Button>
                </div>
              </div>
            </div>
            <div className="home-composer-hint">
              {submitting && <span role="status">Sending…</span>}
              <span>{onViewSkills ? "/ Skills · @ Connectors" : "Enter to send · Shift+Enter for new line"}</span>
            </div>
          </form>

          <HomeBots sessions={sessions} onViewAll={onViewBots} onOpenSession={onSelectSession} />
        </div>
      </section>
    )
  }

  const isRunning = session.status === "running" || session.status === "allocating"
  const desktopBusy = computer.open || computer.state?.recording || computer.state?.controlled
  const sessionIds = new Set(sessions.map(s => s.id))
  const parent = sessions.find(item => item.id === session.parentSessionId)
  const pendingApprovals = approvals.filter((a) => a.status === "pending")
  const harnessLabel = harness?.name ?? session.harnessId

  return (
    <div className="conversation">
      <header className="topbar">
        <div>
          <h1>{session.title}</h1>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`status ${isRunning ? "running" : session.status === "waiting_approval" ? "waiting" : ""}`}>
              {session.status}
            </span>
            <span className="muted">{harnessLabel}</span>
            {session.sandboxId && (
              <span className="hidden font-mono text-[11px] muted md:inline">
                epoch {session.writerEpoch}
              </span>
            )}
          </div>
        </div>

        <div className="header-controls">
          {parent && session.taskKey && (
            <Button variant="ghost" size="sm" onClick={() => onSelectSession(parent.id)}>Back to chat</Button>
          )}
          <ComputerButton computer={computer} />
          {session.sandboxId && session.status === "idle" && (
            <Button variant="outline" size="sm" disabled={desktopBusy}
              title={computer.open ? "Close Computer before pausing" : undefined}
              onClick={() => void onCheckpoint()}>
              <PauseCircle size={14} className="mr-1.5" /> Pause
            </Button>
          )}
        </div>
      </header>

      <div className={`workspace ${!computer.open ? "panel-closed" : computer.expanded ? "computer-expanded" : ""}`}>
        <div className="chat">
          <SpaceBackdrop variant="chat" />
          <div className="transcript">
            {timeline.map((item) => {
              if (item.kind === "task_started" || item.kind === "task_result") {
                const taskId = String(item.payload.taskId)
                return (
                  <article key={item.id} className="message assistant">
                    <div className="message-author">Background task · {String(item.payload.status ?? "Started")}</div>
                    {sessionIds.has(taskId) ? (
                      <button type="button" className="bot-task-link" onClick={() => onSelectSession(taskId)}>
                        {String(item.payload.title)} <ArrowUpRight size={14} />
                      </button>
                    ) : <span>{String(item.payload.title)}</span>}
                    {item.text && <div className="message-content"><ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown></div>}
                  </article>
                )
              }
              if (item.kind === "user_message") {
                return (
                  <article key={item.id} className="message user">
                    <div className="message-author">You</div>
                    <div className="user-bubble">
                      <div className="message-content"><MessageText text={item.text ?? ""} mentions={item.payload.mentions} /></div>
                    </div>
                  </article>
                )
              }
              if (item.kind === "assistant_message" || item.kind === "assistant_stream") {
                const msgHarnessLabel =
                  typeof item.payload.harnessName === "string"
                    ? item.payload.harnessName
                    : typeof item.payload.harnessId === "string"
                      ? (harnesses.find((h) => h.id === item.payload.harnessId)?.name ?? item.payload.harnessId)
                      : harnessLabel
                return (
                  <article key={item.id} className="message assistant">
                    <div className="message-author">{msgHarnessLabel}</div>
                    <div className="message-content">
                      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={captureLinks(session.id, computer.state?.media)}>
                        {item.text ?? ""}
                      </ReactMarkdown>
                    </div>
                  </article>
                )
              }
              if (item.kind === "tool_call" || item.kind === "tool_result") {
                return null
              }
              if (item.kind === "error") {
                return (
                  <div
                    key={item.id}
                    className="mb-4 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
                  >
                    {item.text || JSON.stringify(item.payload)}
                  </div>
                )
              }
              return (
                <div key={item.id} className="mb-3 text-center text-[11px] muted">
                  {item.kind.replace(/_/g, " ")}
                  {item.text ? ` · ${item.text}` : ""}
                </div>
              )
            })}

            {isRunning && (
              <div className="working">
                <span className="running-dot animate-pulse" />
                <span>Working…</span>
              </div>
            )}

            {pendingApprovals.map((a) => (
              <div
                key={a.id}
                className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5"
              >
                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-amber-500">
                  <ShieldAlert size={14} /> Approval Required: {a.toolName} — {a.summary}
                </div>
                <pre className="mb-3 rounded bg-background/60 p-2 text-[11px]">
                  {JSON.stringify(a.input, null, 2)}
                </pre>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => void onDecideApproval(a.id, true)}>
                    <Check size={13} className="mr-1" /> Approve
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void onDecideApproval(a.id, false)}>
                    <X size={13} className="mr-1" /> Deny
                  </Button>
                </div>
              </div>
            ))}

            <div ref={endRef} />
          </div>

          <div className="composer-wrap">
            {submissionError && <p className="home-connection-error" role="alert">{submissionError}</p>}
            <form onSubmit={submit} className="composer">
              <div className="composer-entry">
                {input}
                <div className="send-actions">
                  {isRunning ? (
                    <Button type="button" variant="ghost" size="icon" aria-label="Stop task" title="Stop task" onClick={() => void onInterrupt()}>
                      <Square size={14} />
                    </Button>
                  ) : (
                    <Button type="submit" size="icon" aria-label="Send message" disabled={submitting || !prompt.trim()}>
                      <Send size={14} />
                    </Button>
                  )}
                </div>
              </div>
              <div className="composer-actions">
                {skillButton}
                {session.isBotChat ? (
                  <Button type="button" variant="ghost" size="sm" disabled={submitting || !prompt.trim()}
                    onClick={() => void submit(undefined, true)}>
                    <Layers size={14} /> Run in background
                  </Button>
                ) : <>
                  {harnesses.length > 0 && (
                    <SessionSelect
                      aria-label="Agent"
                      value={session.harnessId}
                      disabled={desktopBusy || isRunning}
                      title={desktopBusy ? "Close Computer before switching agents" : undefined}
                      onChange={(e) => {
                        const next = e.target.value
                        if (next && next !== session.harnessId) {
                          void onSwitchHarness(next)
                        }
                      }}
                      className="session-select-agent"
                    >
                      {harnesses.map((h) => (
                        <option key={h.id} value={h.id} className="bg-background text-foreground">
                          {h.name}
                        </option>
                      ))}
                    </SessionSelect>
                  )}
                  <SessionSelect
                    aria-label="Model"
                    value={selectedModel}
                    onChange={(e) => onChangeModel(e.target.value)}
                    className="session-select-model"
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id} className="bg-background text-foreground">
                        {m.id}
                      </option>
                    ))}
                  </SessionSelect>
                </>}
              </div>
            </form>
            <div className="composer-hint">{onViewSkills ? "/ Skills · @ Connectors" : "Enter to send · Shift+Enter for new line"}</div>
          </div>
        </div>
        {computer.open && <ComputerPanel key={session.writerEpoch} computer={computer} session={session} />}
      </div>
    </div>
  )
}
