import { type MouseEvent, useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { ArrowUp, Download, Paperclip, Square, Terminal } from "lucide-react"
import { initializeAppearance } from "../appearance"
import { MoyaiBrand } from "../brand"
import { Markdown } from "../components/Markdown"
import { SessionActivity } from "../components/SessionActivity"
import { SessionStatus } from "../components/SessionStatus"
import "../../ui/theme.css"
import "../style.css"
import "../components/session.css"
import "../components/markdown.css"
import "../home.css"
import "./local.css"

initializeAppearance()
const token = location.hash.slice(1) || sessionStorage.getItem("local")
if (token) sessionStorage.setItem("local", token)
history.replaceState(null, "", "/")
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
const worker = new Worker("/shell.js", { type: "module" })

type Config = { model: string; configured: boolean }
type Message = {
  role: "user" | "assistant" | "tool"
  content: string | null
  tool_call_id?: string
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
}
type Line =
  | { kind: "user" | "assistant"; text: string }
  | { kind: "command"; command: string; output: string; exitCode: number; id?: string }

// Only one operation can be in flight. Wait for its reply even on Stop so
// changes made before cancellation are reflected in the file list.
class SandboxFailure extends Error {}
function request<T>(data: object, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => worker.postMessage({ cancel: true })
    const finish = () => {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", cancel)
      worker.onmessage = worker.onerror = null
    }
    const fail = () => {
      finish()
      worker.terminate()
      reject(new SandboxFailure("Sandbox stopped responding. Reload to start a fresh workspace."))
    }
    const timeout = setTimeout(fail, 15000)
    worker.onerror = fail
    worker.onmessage = ({ data }) => {
      finish()
      if (data.error) reject(new Error(data.error))
      else resolve(data)
    }
    signal?.addEventListener("abort", cancel)
    worker.postMessage(data)
  })
}
const ready = Promise.all([
  request({}),
  fetch("/api/local", { headers }).then(async (response) => {
    if (!response.ok) throw new Error("Open the full link printed by npm run moyai.")
    return (await response.json()) as Config
  }),
])

function TranscriptLine({ line }: { line: Line }) {
  if (line.kind === "command") {
    const { command, output, exitCode, id } = line
    if (id)
      return (
        <SessionActivity
          tools={[
            { id, name: "Run command", state: exitCode ? "failed" : "done", details: { command, output, exitCode } },
          ]}
          omitted={0}
          running={false}
        />
      )
    return (
      <article className="local-command">
        <pre>{`$ ${command}\n${output}\nExit ${exitCode}`}</pre>
      </article>
    )
  }
  return line.kind === "assistant" ? (
    <Markdown text={line.text} />
  ) : (
    <article className="user-message">{line.text}</article>
  )
}

function App() {
  const [config, setConfig] = useState<Config>()
  const [lines, setLines] = useState<Line[]>([])
  const [files, setFiles] = useState<string[]>([])
  const [error, setError] = useState("")
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState("")
  const messages = useRef<Message[]>([])
  const input = useRef<HTMLInputElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const end = useRef<HTMLDivElement>(null)
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    ready
      .then(([, settings]) => setConfig(settings))
      .catch((e) => {
        setError(e.message)
        setFailed(true)
      })
  }, [])
  useEffect(() => {
    end.current?.scrollIntoView()
  }, [lines, busy])
  const append = (line: Line) => setLines((previous) => [...previous, line])

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (active.current || !config || failed) return
    setError("")
    setBusy(true)
    const controller = (active.current = new AbortController())
    try {
      await action(controller.signal)
    } catch (e) {
      if (e instanceof SandboxFailure) setFailed(true)
      setError(controller.signal.aborted && !(e instanceof SandboxFailure) ? "Stopped" : (e as Error).message)
    } finally {
      active.current = null
      setBusy(false)
    }
  }

  async function execute(command: string, signal: AbortSignal, id?: string) {
    const { files, output, exitCode } = await request<{ files: string[]; output: string; exitCode: number }>(
      { command },
      signal,
    )
    setFiles(files)
    signal.throwIfAborted()
    append({ kind: "command", command, output, exitCode, id })
    return `${output}\nExit ${exitCode}`
  }

  async function send(signal: AbortSignal) {
    const text = draft.trim()
    setDraft("")
    if (text.startsWith("$ ")) {
      await execute(text.slice(2), signal)
      return
    }
    append({ kind: "user", text })
    const turn: Message[] = [
      ...messages.current,
      { role: "user", content: `Workspace files: ${JSON.stringify(files)}\n${text}` },
    ]
    try {
      for (let step = 0; step < 16; step++) {
        const response = await fetch("/api/chat", { method: "POST", headers, body: JSON.stringify(turn), signal })
        if (response.status === 413) {
          // Forget a turn that can never be sent so a shorter message still works.
          turn.splice(messages.current.length)
          throw new Error("Conversation too large. Download your files before reloading.")
        }
        if (!response.ok) throw new Error("Model request failed. Check your key, model and endpoint.")
        const message: Message = await response.json()
        turn.push(message)
        if (message.content) append({ kind: "assistant", text: message.content })
        if (!message.tool_calls?.length) return
        for (const call of message.tool_calls) {
          signal.throwIfAborted()
          const { command } = JSON.parse(call.function.arguments)
          if (call.function.name !== "shell" || typeof command !== "string" || !command.trim())
            throw new Error("Invalid shell request")
          turn.push({ role: "tool", tool_call_id: call.id, content: await execute(command, signal, call.id) })
        }
      }
      throw new Error("Reached the 16 request limit for this turn.")
    } finally {
      // Remember a turn that ended early. Every tool call needs a result for
      // the next request to be valid.
      const last = turn.map((message) => !!message.tool_calls).lastIndexOf(true)
      for (const call of turn[last]?.tool_calls?.slice(turn.length - 1 - last) ?? [])
        turn.push({ role: "tool", tool_call_id: call.id, content: "Interrupted before a result was recorded." })
      messages.current = turn
    }
  }

  // Assistant replies link to workspace files by relative path. Following one
  // would leave the page and lose the workspace. Other schemes keep the page.
  function open(event: MouseEvent) {
    const link = (event.target as Element).closest("a")
    // Unsafe links render with an empty address, which would reload the page.
    const href = link?.getAttribute("href") ?? ""
    if (!link || link.target === "_blank" || /^[a-z][a-z\d+.-]*:/i.test(href)) return
    event.preventDefault()
    // The address stays clean: a reload reads the access token from the hash.
    if (href.startsWith("#")) return document.getElementById(href.slice(1))?.scrollIntoView()
    const { pathname } = new URL(href, "file:///workspace/")
    const path = files.find((file) => encodeURI(file) === pathname || file === pathname)
    if (path) void run((signal) => download(path, signal))
  }

  async function download(path: string, signal: AbortSignal) {
    const { bytes } = await request<{ bytes: Uint8Array<ArrayBuffer> }>({ download: path })
    signal.throwIfAborted()
    const link = document.createElement("a")
    link.href = URL.createObjectURL(new Blob([bytes]))
    link.download = path.split("/").pop()!
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }

  const available = config && !busy && !failed
  const canSend = available && draft.trim() && (config.configured || draft.trim().startsWith("$ "))
  const composer = (
    <div className="composer-wrap">
      {error && <p role="alert">{error}</p>}
      {files.length > 0 && (
        <div className="local-files">
          {files.map((path) => (
            <button key={path} disabled={!available} onClick={() => run((signal) => download(path, signal))}>
              <Download size={14} />
              {path.slice("/workspace/".length)}
            </button>
          ))}
        </div>
      )}
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault()
          if (canSend) void run(send)
        }}
      >
        <textarea
          autoFocus
          aria-label="Message"
          placeholder={config?.configured ? "Ask Moyai or type $ for a shell command" : "Try $ ls -la"}
          ref={editor}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}
        />
        <div className="composer-actions">
          <div className="composer-tools">
            <input
              hidden
              type="file"
              ref={input}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ""
                if (!file) return
                void run(async (signal) => {
                  setFiles((await request<{ files: string[] }>({ file }, signal)).files)
                  signal.throwIfAborted()
                })
              }}
            />
            <button
              type="button"
              aria-label="Upload file"
              title="Upload file"
              disabled={!available}
              onClick={() => input.current?.click()}
            >
              <Paperclip size={17} />
            </button>
            <span>{config?.configured ? config.model : "Local shell"}</span>
          </div>
          {busy ? (
            <button className="composer-stop" type="button" aria-label="Stop" onClick={() => active.current?.abort()}>
              <Square size={15} />
            </button>
          ) : (
            <button className="composer-send" aria-label="Send" disabled={!canSend}>
              <ArrowUp size={18} />
            </button>
          )}
        </div>
      </form>
      {config && !config.configured && (
        <small>
          Set <code>OPENAI_API_KEY</code> and restart to use AI chat.
        </small>
      )}
      <small>Files stay in this tab until reload. Download them to keep changes.</small>
    </div>
  )
  return (
    <div className="conversation local">
      <header className="topbar">
        <div className="session-heading">
          <MoyaiBrand />
          Local
        </div>
        <SessionStatus status={failed ? "failed" : !config ? "allocating" : busy ? "running" : "idle"} />
      </header>
      {!lines.length ? (
        <main className="home">
          <div className="home-content">
            <h1>What are we building?</h1>
            {composer}
            <div className="session-access">
              <button
                disabled={!available}
                onClick={() => {
                  setDraft("$ echo 'console.log(\"Hello, Moyai\")' > hello.js && js hello.js")
                  editor.current?.focus()
                }}
              >
                <Terminal size={15} />
                Try JavaScript
              </button>
            </div>
          </div>
        </main>
      ) : (
        <main className="chat">
          <div className="transcript">
            <div className="transcript-body" onClick={open}>
              {lines.map((line, i) => (
                <TranscriptLine line={line} key={i} />
              ))}
              <div ref={end} />
            </div>
          </div>
          {composer}
        </main>
      )}
    </div>
  )
}
createRoot(document.getElementById("root")!).render(<App />)
