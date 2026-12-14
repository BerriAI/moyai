import React from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  ArrowRightLeft,
  ArrowUpRight,
  Bug,
  Check,
  ChevronDown,
  Clock3,
  Code2,
  ListChecks,
  PauseCircle,
  Send,
  ShieldAlert,
  Square,
  X,
} from "lucide-react"
import type { Approval, HarnessEntry, Session, SessionEvent } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { SpaceBackdrop } from "../space-backdrop"
import "../home.css"
import type { ModelItem } from "../v2-api"

function SessionSelect({ className = "", children, ...props }: React.ComponentProps<"select">) {
  return (
    <span className={`session-select ${className}`}>
      <select {...props}>{children}</select>
      <ChevronDown size={12} aria-hidden="true" />
    </span>
  )
}

const STARTERS = [
  {
    label: "Review code",
    detail: "Find the edge cases",
    prompt: "Review my changes for bugs and improvements.",
    Icon: Code2,
  },
  {
    label: "Fix a bug",
    detail: "Trace it to the source",
    prompt: "Help me investigate and fix this bug: ",
    Icon: Bug,
  },
  {
    label: "Plan a feature",
    detail: "Make the next change clear",
    prompt: "Help me plan and implement this feature: ",
    Icon: ListChecks,
  },
] as const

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
  onChangeHarness: (id: string) => void
  onChangeModel: (id: string) => void
  onSubmitPrompt: (prompt: string) => Promise<void>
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
  onChangeHarness,
  onChangeModel,
  onSubmitPrompt,
  onInterrupt,
  onCheckpoint,
  onSwitchHarness,
  onDecideApproval,
}: SessionViewProps) {
  const [prompt, setPrompt] = React.useState("")
  const [submitting, setSubmitting] = React.useState(false)
  const [switchTarget, setSwitchTarget] = React.useState("")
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

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const trimmed = prompt.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setPrompt("")
    try {
      await onSubmitPrompt(trimmed)
    } finally {
      setSubmitting(false)
    }
  }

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
    for (const evt of events) {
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

          <form className="home-form" onSubmit={submit}>
            <div className="composer home-composer">
              <div className="home-editor-input">
                <textarea
                  ref={promptRef}
                  aria-label="Message"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault()
                      void submit()
                    }
                  }}
                  placeholder="Describe a change, paste an error, or ask a question…"
                  rows={4}
                />
              </div>
              <div className="composer-actions">
                <div className="home-composer-tools" />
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
              <span>Enter to send · Shift+Enter for new line</span>
            </div>
          </form>

          {recent.length > 0 && (
            <section className="home-recent" aria-labelledby="home-recent-heading">
              <div className="home-recent-header">
                <h2 id="home-recent-heading">Recent sessions</h2>
              </div>
              <ul>
                {recent.map((s) => (
                  <li key={s.id}>
                    <Button
                      type="button"
                      variant="ghost"
                      className="home-recent-link"
                      onClick={() => onSelectSession(s.id)}
                    >
                      <Clock3 size={13} />
                      <span>{s.title}</span>
                      <ArrowUpRight size={13} />
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <div className="home-starters" role="group" aria-label="Start with a prompt" aria-hidden={Boolean(prompt.trim())}>
            <p className="home-starters-heading">Start with</p>
            {STARTERS.map(({ label, detail, prompt: starterPrompt, Icon }) => (
              <button
                key={label}
                type="button"
                disabled={submitting || Boolean(prompt.trim())}
                onClick={() => {
                  setPrompt(starterPrompt)
                  promptRef.current?.focus()
                }}
              >
                <Icon size={14} />
                <span className="home-starter-label">{label}</span>
                <span className="home-starter-detail muted">{detail}</span>
                <ArrowUpRight size={12} className="home-starter-arrow" />
              </button>
            ))}
          </div>
        </div>
      </section>
    )
  }

  const isRunning = session.status === "running" || session.status === "allocating"
  const pendingApprovals = approvals.filter((a) => a.status === "pending")
  const harnessLabel = harnesses.find((h) => h.id === session.harnessId)?.name ?? session.harnessId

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
          {session.sandboxId && session.status === "idle" && (
            <Button variant="outline" size="sm" onClick={() => void onCheckpoint()}>
              <PauseCircle size={14} className="mr-1.5" /> Pause
            </Button>
          )}
          <SessionSelect
            aria-label="Switch agent"
            value={switchTarget}
            onChange={(e) => setSwitchTarget(e.target.value)}
            className="session-select-switch"
          >
            <option value="">Switch agent…</option>
            {harnesses
              .filter((h) => h.id !== session.harnessId)
              .map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
          </SessionSelect>
          {switchTarget && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const target = switchTarget
                setSwitchTarget("")
                void onSwitchHarness(target)
              }}
            >
              <ArrowRightLeft size={13} className="mr-1" /> Fork
            </Button>
          )}
        </div>
      </header>

      <div className="workspace panel-closed">
        <div className="chat">
          <SpaceBackdrop variant="chat" />
          <div className="transcript">
            {timeline.map((item) => {
              if (item.kind === "user_message") {
                return (
                  <article key={item.id} className="message user">
                    <div className="message-author">You</div>
                    <div className="user-bubble">
                      <div className="message-content">{item.text}</div>
                    </div>
                  </article>
                )
              }
              if (item.kind === "assistant_message" || item.kind === "assistant_stream") {
                return (
                  <article key={item.id} className="message assistant">
                    <div className="message-author">{harnessLabel}</div>
                    <div className="message-content">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text ?? ""}</ReactMarkdown>
                    </div>
                  </article>
                )
              }
              if (item.kind === "tool_call" || item.kind === "tool_result") {
                return (
                  <div key={item.id} className="activity-row font-mono text-xs muted">
                    <span className="font-semibold">{item.kind}:</span>{" "}
                    {JSON.stringify(item.payload)}
                  </div>
                )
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
            <form onSubmit={submit} className="composer">
              <div className="composer-entry">
                <textarea
                  ref={promptRef}
                  aria-label="Follow-up message"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault()
                      void submit()
                    }
                  }}
                  placeholder="Send a follow-up message…"
                  rows={1}
                />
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
              </div>
            </form>
            <div className="composer-hint">Enter to send · Shift+Enter for new line</div>
          </div>
        </div>
      </div>
    </div>
  )
}
