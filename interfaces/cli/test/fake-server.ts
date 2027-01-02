import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { sealSignIn } from "../../../packages/shared/src/desktop-sign-in"

type Payload = Record<string, unknown>
export type Script = { kind: string; payload: Payload; wait?: number }[]

/** What a short coding turn looks like on the wire. */
export const TURN: Script = [
  { kind: "sandbox_allocated", payload: { sandboxId: "sbx-1" }, wait: 300 },
  { kind: "thought_delta", payload: { text: "Look at the tests first." }, wait: 600 },
  { kind: "assistant_delta", payload: { text: "I'll check the **failing test** " }, wait: 500 },
  { kind: "assistant_delta", payload: { text: "before changing `retry.ts`.\n" }, wait: 200 },
  { kind: "tool_call", payload: { callId: "c0", name: "mcp__orchestration__set_session_title" }, wait: 300 },
  { kind: "tool_result", payload: { callId: "c0", output: "", isError: false, title: "Fix retry count" }, wait: 200 },
  { kind: "tool_call", payload: { callId: "c1", name: "Bash", details: { kind: "execute", command: "npm test -- retry" } }, wait: 400 },
  { kind: "tool_result", payload: { callId: "c1", output: "", isError: false, details: { output: "✖ retries three times\n  expected 3, got 2\n1 failing", exitCode: 1 } }, wait: 900 },
  { kind: "plan", payload: { entries: [{ content: "Reproduce the failure", status: "completed" }, { content: "Fix the retry count", status: "in_progress" }, { content: "Run the tests", status: "pending" }] }, wait: 300 },
  { kind: "tool_call", payload: { callId: "c2", name: "Edit", details: { kind: "edit", path: "src/retry.ts" } }, wait: 500 },
  { kind: "tool_result", payload: { callId: "c2", output: "", isError: false, details: { edits: [{ path: "src/retry.ts", oldText: "for (let i = 1; i < attempts; i++) {", newText: "for (let i = 0; i < attempts; i++) {" }] } }, wait: 500 },
  { kind: "assistant_delta", payload: { text: "Fixed. The loop started at 1, so it ran one attempt short:\n\n- `src/retry.ts` now counts from 0\n- the retry test passes" }, wait: 500 },
  { kind: "assistant_message", payload: { text: "Fixed. The loop started at 1, so it ran one attempt short:\n\n- `src/retry.ts` now counts from 0\n- the retry test passes" }, wait: 400 },
]

interface FakeSession {
  id: string; title: string; status: string; harnessId: string; modelId: string; lastActiveAt: string
  events: Payload[]; listeners: Set<(event: Payload) => void>; runs: number; timers: NodeJS.Timeout[]
}

/** A stand-in Moyai that needs the session cookie and plays `script` for every message. */
export async function fakeServer(options: { script?: Script; speed?: number; port?: number } = {}) {
  const sessions = new Map<string, FakeSession>()
  const calls: { method: string; path: string; body: Payload }[] = []
  const state = { approvals: [] as Payload[], failApprovals: 0, beforeSwitchReply: undefined as (() => Promise<void>) | undefined, script: options.script ?? TURN, cookie: "moyai_session=ok" }
  const speed = options.speed ?? 0

  const summary = ({ events: _events, listeners: _listeners, timers: _timers, runs: _runs, ...session }: FakeSession) => session

  function emit(session: FakeSession, runId: string | null, kind: string, payload: Payload) {
    const event = { id: `evt-${session.events.length + 1}`, sessionId: session.id, runId, seq: session.events.length + 1, kind, payload, createdAt: new Date().toISOString() }
    session.events.push(event)
    for (const listener of session.listeners) listener(event)
    return event
  }

  function turn(session: FakeSession, prompt: string) {
    const runId = `run-${++session.runs}`
    session.status = "running"
    emit(session, runId, "user_message", { text: prompt, userId: "user-1" })
    let at = 0
    for (const step of state.script) {
      at += (step.wait ?? 0) * speed
      session.timers.push(setTimeout(() => {
        emit(session, runId, step.kind, step.payload)
        // The agent titles its own session with a tool call.
        if (step.kind === "tool_result" && typeof step.payload.title === "string") session.title = step.payload.title
        if (step.kind === "assistant_message" || step.kind === "error") session.status = "idle"
      }, at))
    }
    return { id: runId, sessionId: session.id, status: "queued", finishedAt: null }
  }

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://localhost")
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Payload : {}
    const json = (status: number, value: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value))
    const path = url.pathname
    if (path === "/api/auth/config") return json(200, { mode: "accounts" })
    if (!path.startsWith("/api/")) return json(404, { error: "Not found" })
    if (!request.headers.cookie?.includes(state.cookie)) return json(401, { error: "Not authenticated" })
    calls.push({ method: request.method ?? "GET", path, body })
    if (path === "/api/me") return json(200, { user: { id: "user-1", email: "ada@example.com", name: "Ada" } })
    if (path === "/api/models") return json(200, { models: [{ id: "anthropic/claude-fable-5" }, { id: "openai/gpt-6.3-astra" }] })
    if (path === "/api/harnesses") return json(200, { harnesses: [{ id: "claude-code", name: "Claude Code" }, { id: "codex", name: "Codex" }] })
    if (path === "/api/sessions" && request.method === "GET") return json(200, { sessions: [...sessions.values()].map(summary) })
    if (path === "/api/sessions" && request.method === "POST") {
      const id = `sess-${sessions.size + 1}`
      const session: FakeSession = { id, title: String(body.prompt).slice(0, 60), status: "idle", harnessId: String(body.harnessId ?? "claude-code"),
        modelId: String(body.modelId ?? "anthropic/claude-fable-5"), lastActiveAt: new Date().toISOString(), events: [], listeners: new Set(), runs: 0, timers: [] }
      sessions.set(id, session)
      return json(201, { session: summary(session), run: turn(session, String(body.prompt)) })
    }
    if (path === "/api/approvals") return state.failApprovals-- > 0 ? json(503, { error: "Try again." }) : json(200, { approvals: state.approvals })
    const approval = /^\/api\/approvals\/([\w-]+)\/decide$/.exec(path)
    if (approval) return json(200, { approval: { id: approval[1] } })
    const match = /^\/api\/sessions\/([\w-]+)(\/[\w-]+)?$/.exec(path)
    const session = match && sessions.get(match[1])
    if (!match || !session) return json(404, { error: "Session not found" })
    if (!match[2] && request.method === "PATCH") {
      session.title = String(body.title)
      return json(200, { ok: true })
    }
    if (!match[2]) return json(200, { session: summary(session), events: session.events, runs: [], approvals: [] })
    if (match[2] === "/messages") return json(202, { run: turn(session, String(body.content)) })
    if (match[2] === "/switch-harness") {
      if (session.status === "running") return json(409, { error: "This session is busy. Check its progress or pending approvals in Moyai." })
      if (body.inPlace) {
        session.harnessId = String(body.harnessId)
        session.modelId = String(body.modelId ?? session.modelId)
        await state.beforeSwitchReply?.()
        return json(200, { session: summary(session) })
      }
      const linked: FakeSession = { ...session, id: `sess-${sessions.size + 1}`, harnessId: String(body.harnessId), modelId: String(body.modelId ?? session.modelId),
        events: session.events.map(event => ({ ...event })), listeners: new Set(), timers: [] }
      sessions.set(linked.id, linked)
      return json(201, { session: summary(linked) })
    }
    if (match[2] === "/interrupt") {
      session.timers.splice(0).forEach(clearTimeout)
      emit(session, `run-${session.runs}`, "status", { status: "interrupted", message: "" })
      session.status = "idle"
      return json(200, { ok: true })
    }
    if (match[2] === "/events") {
      response.writeHead(200, { "content-type": "text/event-stream" })
      const write = (event: Payload) => response.write(`id: ${String(event.seq)}\ndata: ${JSON.stringify(event)}\n\n`)
      const after = Number(url.searchParams.get("afterSeq") ?? 0)
      session.events.filter(event => Number(event.seq) > after).forEach(write)
      session.listeners.add(write)
      request.on("close", () => session.listeners.delete(write))
      return
    }
    json(404, { error: "Not found" })
  })
  await new Promise<void>(ready => server.listen(options.port ?? 0, "127.0.0.1", ready))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin, calls, sessions, state,
    close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() }),
    /** What the browser does once the person approves the sign-in link. */
    async approve(link: string) {
      const { key, port, state: attempt } = Object.fromEntries(new URL(link).searchParams)
      const reply = new URL(`http://127.0.0.1:${port}/signed-in`)
      reply.search = new URLSearchParams({ state: attempt, session: sealSignIn([{ name: "moyai_session", value: "ok" }], key, attempt) }).toString()
      return (await fetch(reply)).status
    },
  }
}

// `tsx test/fake-server.ts` serves a demo to try the terminal against.
if (process.argv[1]?.endsWith("fake-server.ts")) {
  void fakeServer({ speed: 1, port: Number(process.env.PORT ?? 0) }).then(({ origin }) => console.log(origin))
}
