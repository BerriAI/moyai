import React from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  ArrowRightLeft,
  Check,
  PauseCircle,
  Send,
  ShieldAlert,
  Square,
  X,
} from "lucide-react"
import type { Approval, Blueprint, HarnessEntry, Session, SessionEvent } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import markWhite from "../assets/moyai-mark-white.svg"
import markBlue from "../assets/moyai-mark-blue.svg"
import type { ModelItem } from "../v2-api"

interface SessionViewProps {
  session: Session | null
  events: SessionEvent[]
  approvals: Approval[]
  harnesses: HarnessEntry[]
  blueprints: Blueprint[]
  models: ModelItem[]
  selectedHarness: string
  selectedBlueprint: string
  selectedModel: string
  onChangeHarness: (id: string) => void
  onChangeBlueprint: (id: string) => void
  onChangeModel: (id: string) => void
  onSubmitPrompt: (prompt: string) => Promise<void>
  onInterrupt: () => Promise<void>
  onCheckpoint: () => Promise<void>
  onSwitchHarness: (harnessId: string) => Promise<void>
  onDecideApproval: (approvalId: string, approved: boolean) => Promise<void>
}

export function SessionView({
  session,
  events,
  approvals,
  harnesses,
  blueprints,
  models,
  selectedHarness,
  selectedBlueprint,
  selectedModel,
  onChangeHarness,
  onChangeBlueprint,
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

  React.useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [events.length])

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
        items.push({ id: evt.id, kind: evt.kind, text: String(evt.payload.text ?? evt.payload.message ?? ""), payload: evt.payload })
      }
    }
    flushStream()
    return items
  }, [events])

  if (!session) {
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-8">
        <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-border bg-card/80 shadow-md">
          <img className="moyai-brand-mark moyai-brand-mark-dark" src={markWhite} width={38} height={38} alt="Moyai" />
          <img className="moyai-brand-mark moyai-brand-mark-light" src={markBlue} width={38} height={38} alt="Moyai" />
        </div>
        <h1 className="mb-1 text-2xl font-semibold tracking-tight">Moyai v2</h1>
        <p className="mb-5 max-w-md text-center text-sm text-muted-foreground">
          Self-hosted orchestration for Claude Code, Codex, Hermes, and custom ACP coding harnesses on OpenSandbox.
        </p>

        <form onSubmit={submit} className="w-full max-w-2xl space-y-3">
          <div className="rounded-xl border border-border bg-card/90 p-3 shadow-lg backdrop-blur">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault()
                  void submit()
                }
              }}
              placeholder="Ask your coding harness to build, debug, or inspect a repository..."
              rows={3}
              className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                <select
                  aria-label="Harness"
                  value={selectedHarness}
                  onChange={(e) => onChangeHarness(e.target.value)}
                  className="max-w-[165px] truncate rounded-md border border-border bg-background px-2 py-1 text-xs"
                >
                  {harnesses.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name} (ACP v{h.capabilities.acpVersion})
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Blueprint"
                  value={selectedBlueprint}
                  onChange={(e) => onChangeBlueprint(e.target.value)}
                  className="max-w-[175px] truncate rounded-md border border-border bg-background px-2 py-1 text-xs"
                >
                  {blueprints.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Model"
                  value={selectedModel}
                  onChange={(e) => onChangeModel(e.target.value)}
                  className="max-w-[155px] truncate rounded-md border border-border bg-background px-2 py-1 text-xs"
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </select>
              </div>
              <Button type="submit" size="sm" disabled={submitting || !prompt.trim()}>
                <Send size={14} className="mr-1" /> Start Session
              </Button>
            </div>
          </div>
        </form>
      </div>
    )
  }

  const isRunning = session.status === "running" || session.status === "allocating"
  const pendingApprovals = approvals.filter((a) => a.status === "pending")

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 px-5 py-3 backdrop-blur">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold">{session.title}</h2>
          <Badge variant="secondary">{session.harnessId}</Badge>
          <Badge variant="outline">{session.runtimeProfile}</Badge>
          <Badge variant="outline">{session.status}</Badge>
          {session.sandboxId && (
            <span className="hidden text-xs text-muted-foreground md:inline">
              sandbox: {session.sandboxId} (epoch {session.writerEpoch})
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {session.sandboxId && session.status === "idle" && (
            <Button variant="outline" size="sm" onClick={() => void onCheckpoint()}>
              <PauseCircle size={14} className="mr-1" /> Checkpoint & Pause
            </Button>
          )}
          <div className="flex items-center gap-1">
            <select
              aria-label="Switch harness"
              value={switchTarget}
              onChange={(e) => setSwitchTarget(e.target.value)}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs"
            >
              <option value="">Switch harness...</option>
              {harnesses
                .filter((h) => h.id !== session.harnessId)
                .map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
            </select>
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
                <ArrowRightLeft size={13} className="mr-1" /> Fork Linked
              </Button>
            )}
          </div>
        </div>
      </header>

      {/* Timeline */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {timeline.map((item) => {
            if (item.kind === "user_message") {
              return (
                <div key={item.id} className="self-end rounded-xl bg-primary px-4 py-2.5 text-sm text-primary-foreground">
                  {item.text}
                </div>
              )
            }
            if (item.kind === "assistant_message" || item.kind === "assistant_stream") {
              return (
                <Card key={item.id} className="prose prose-sm dark:prose-invert max-w-none p-4">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text ?? ""}</ReactMarkdown>
                </Card>
              )
            }
            if (item.kind === "tool_call" || item.kind === "tool_result") {
              return (
                <div key={item.id} className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 font-mono text-xs">
                  <span className="font-semibold">{item.kind === "tool_call" ? `Tool: ${String(item.payload.name ?? "")}` : "Tool result"}</span>
                  <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-[11px] opacity-80">
                    {JSON.stringify(item.payload.input ?? item.payload.output ?? item.payload, null, 2)}
                  </pre>
                </div>
              )
            }
            if (item.kind === "error") {
              return (
                <div key={item.id} className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {item.text}
                </div>
              )
            }
            return (
              <div key={item.id} className="text-center text-[11px] text-muted-foreground">
                {item.kind.replace(/_/g, " ")}
                {item.text ? ` — ${item.text}` : ""}
              </div>
            )
          })}

          {pendingApprovals.map((a) => (
            <Card key={a.id} className="flex items-center justify-between border-amber-500/50 bg-amber-500/10 p-3">
              <div className="flex items-center gap-2 text-xs">
                <ShieldAlert size={16} className="text-amber-500" />
                <div>
                  <div className="font-semibold">Approval required: {a.toolName}</div>
                  <div className="text-muted-foreground">{a.summary}</div>
                </div>
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant="default" onClick={() => void onDecideApproval(a.id, true)}>
                  <Check size={14} className="mr-1" /> Approve
                </Button>
                <Button size="sm" variant="outline" onClick={() => void onDecideApproval(a.id, false)}>
                  <X size={14} className="mr-1" /> Deny
                </Button>
              </div>
            </Card>
          ))}
          <div ref={endRef} />
        </div>
      </div>

      {/* Composer */}
      <form onSubmit={submit} className="border-t border-border bg-card/80 px-5 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                void submit()
              }
            }}
            rows={2}
            placeholder={
              session.status === "paused"
                ? "Send a follow-up to resume from checkpoint on a fresh warm sandbox..."
                : "Send a follow-up turn..."
            }
            className="flex-1 resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none"
          />
          {isRunning ? (
            <Button type="button" variant="destructive" size="sm" onClick={() => void onInterrupt()}>
              <Square size={14} className="mr-1" /> Stop
            </Button>
          ) : (
            <Button type="submit" size="sm" disabled={submitting || !prompt.trim()}>
              <Send size={14} className="mr-1" /> Send
            </Button>
          )}
        </div>
      </form>
    </div>
  )
}
