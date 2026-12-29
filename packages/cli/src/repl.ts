import { setTimeout as delay } from "node:timers/promises"
import { TEST_PASSWORD_TOOL } from "../../shared/src/test-password"
import { Client, openInBrowser, type Session } from "./client"
import { Screen } from "./screen"
import { truncate, width, type Theme } from "./theme"
import { BULLET, endsRun, Transcript, type Line } from "./transcript"

const COMMANDS = [
  { name: "/help", description: "Show commands and shortcuts" },
  { name: "/new", description: "Start a new session" },
  { name: "/resume", description: "Pick up one of your sessions" },
  { name: "/rename", description: "Give this session a title" },
  { name: "/model", description: "Choose the model for your next messages" },
  { name: "/harness", description: "Choose the harness that runs this session" },
  { name: "/open", description: "Open this session in the browser" },
  { name: "/browser", description: "Open Moyai in the browser" },
  { name: "/status", description: "Show the server, account and session" },
  { name: "/exit", description: "Quit" },
]
const REPLAY_LINES = 200
const APPROVAL_RETRY_MS = 1000

export interface ReplOptions {
  prompt?: string
  resume?: string
  modelId?: string
  harnessId?: string
  name: string
  email: string
  version: string
}

// The Moyai logo, a moai in profile: two pixels to a cell, in the terminal's own text color so it shows on dark and light.
const LOGO = [
  ".....#######....", "....#########...", "....##########..", ".##.###########.", ".##.###.....###.", ".##.####.##.....",
  ".##.####.###....", ".##.####.####...", ".##.####.#####..", ".##.#####.......", "....##########..", "....######......",
  "....#########...", "....#.#######...", "..###.########..", ".####.#########.",
]

const mascot = () => Array.from({ length: LOGO.length / 2 }, (_, row) => [...LOGO[row * 2]].map((top, column) => {
  const bottom = LOGO[row * 2 + 1][column]
  return top === "#" ? (bottom === "#" ? "█" : "▀") : bottom === "#" ? "▄" : " "
}).join(""))

function ago(time: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(time)) / 60_000))
  return minutes < 60 ? `${minutes}m ago` : minutes < 1_440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1_440)}d ago`
}

export interface Welcome { version: string; name: string; email: string; host: string; recent: Session[]; columns: number; now?: number }

/** The startup panel: who and where on the left, what to do next on the right. The right side is dropped in a narrow terminal. */
export function welcome(theme: Theme, { version, name, email, host, recent, columns, now = Date.now() }: Welcome): string[] {
  const total = Math.max(24, Math.min(columns - 1, 96))
  const leftSize = total >= 72 ? 32 : total - 4
  const rightSize = total - 7 - leftSize
  const center = (row: string) => {
    const gap = Math.max(0, leftSize - width(row))
    return " ".repeat(gap >> 1) + row + " ".repeat(gap - (gap >> 1))
  }
  const first = name.trim().split(/\s+/)[0]
  const left = [
    "", theme.bold(truncate(`Welcome back${first ? ` ${first}` : ""}!`, leftSize)), "",
    ...mascot(), "",
    theme.muted(truncate(email, leftSize)), theme.muted(truncate(`${host} · cloud sandbox`, leftSize)), "",
  ].map(center)
  const heading = (text: string) => theme.bold(theme.accent(text))
  const right = [
    heading("Tips for getting started"), "Describe a task and press enter", "/resume picks up a session, /model switches models",
    "Close the terminal and the session keeps running", theme.muted("─".repeat(Math.max(0, rightSize))), heading("Recent sessions"),
    ...(recent.length ? recent.slice(0, 4).map(session => `${theme.muted(ago(session.lastActiveAt, now).padEnd(8))}${session.title}`) : [theme.muted("No sessions yet")]),
  ].map(row => truncate(row, rightSize))
  const side = theme.accent("│")
  const title = ` ${theme.bold(theme.accent("Moyai"))} ${theme.muted(truncate(`v${version}`, total - 13))} `
  const rows = left.map((row, index) => rightSize > 0
    ? `${side} ${row} ${side} ${right[index] ?? ""}${" ".repeat(rightSize - width(right[index] ?? ""))} ${side}`
    : `${side} ${row} ${side}`)
  return [`${theme.accent("╭───")}${title}${theme.accent(`${"─".repeat(Math.max(0, total - 5 - width(title)))}╮`)}`, ...rows, theme.accent(`╰${"─".repeat(total - 2)}╯`), ""]
}

/** The interactive terminal: one session at a time, streamed as it happens. */
export async function repl(client: Client, theme: Theme, options: ReplOptions): Promise<void> {
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>()
  let transcript = new Transcript(theme)
  let session: Session | undefined
  let modelId = options.modelId
  let harnessId = options.harnessId
  let stream: AbortController | undefined
  let asking: string | undefined
  /** The message being handed to the server. Until it lands, the session and its harness are not settled. */
  let delivering: Promise<void> | undefined
  /** Counts the times the person chose a session and the messages they sent, so slow work can tell it was overtaken. */
  let moves = 0, sends = 0

  const show = (lines: Line[]) => screen.print(lines.map(line => line.text))
  const say = (...messages: string[]) => screen.print([...messages.map(message => theme.muted(message)), ""])
  const fail = (error: unknown) => screen.print([`${theme.danger(BULLET)} ${theme.danger(error instanceof Error ? error.message : String(error))}`, ""])

  const screen = new Screen(process.stdin, process.stdout, theme, {
    submit: text => void submit(text).catch(fail),
    interrupt: () => { if (session) void client.interrupt(session.id).catch(fail) },
    exit: () => finish(),
    commands: prefix => COMMANDS.filter(command => command.name.startsWith(prefix)),
  })

  function refresh() {
    screen.pending = transcript.pending
    screen.status = [session?.harnessId ?? harnessId, modelId ?? session?.modelId].filter(Boolean).join(" · ")
    screen.label = session?.title ?? "New session"
    screen.title(session ? `✳ ${session.title}` : "Moyai")
    screen.setBusy(transcript.busy ? transcript.activity : null)
    screen.render()
    const [approval] = transcript.approvals.values()
    if (!approval || !session || asking === approval.id || screen.dialog) return
    asking = approval.id
    void ask(session.id, approval.id, transcript).catch(fail)
  }

  /** The agent is waiting on this request, so keep trying until it loads or no longer needs an answer. */
  async function loadApproval(sessionId: string, id: string, waiting: () => boolean) {
    for (let failed = false; waiting(); await delay(APPROVAL_RETRY_MS, undefined, { ref: false })) {
      try { return await client.approval(sessionId, id) } catch (error) {
        if (!failed) fail(error)
        failed = true
      }
    }
  }

  async function ask(sessionId: string, id: string, current: Transcript) {
    // It can be answered elsewhere, or another dialog can open, while the request loads.
    const waiting = () => transcript === current && current.approvals.has(id)
    const approval = await loadApproval(sessionId, id, waiting)
    while (waiting() && screen.dialog) await delay(200, undefined, { ref: false })
    if (!waiting()) return
    const pending = approval?.status === "pending" ? approval : undefined
    const options = ["Yes", ...(pending?.toolName === TEST_PASSWORD_TOOL ? [] : ["Yes, and don’t ask again for this tool"]), "No"]
    const choice = pending && await screen.ask("Tool use", [theme.bold(pending.toolName), ...pending.summary.split("\n").slice(0, 8)], options)
    current.approvals.delete(id)
    asking = undefined
    if (choice !== undefined) {
      const approved = choice !== null && choice < options.length - 1
      await client.decide(id, approved, approved && choice > 0).catch(fail)
    }
    refresh()
  }

  function follow(id: string) {
    stream?.abort()
    const current = stream = new AbortController()
    const following = transcript
    void (async () => {
      for await (const event of client.events(id, following.lastSeq, current.signal)) {
        show(following.push(event))
        refresh()
        // The agent names its own session during the first turn, and the title can change from another surface.
        if (event.kind === "tool_result" || endsRun(event)) void retitle(id)
      }
    })().catch(error => { if (!current.signal.aborted) { fail(error); finish() } })
  }

  async function retitle(id: string) {
    const latest = (await client.sessions().catch(() => [])).find(item => item.id === id)
    if (!latest || session?.id !== id || session.title === latest.title) return
    session = { ...session, title: latest.title }
    refresh()
  }

  function reset() {
    stream?.abort()
    transcript = new Transcript(theme)
    session = undefined
    asking = undefined
    refresh()
  }

  /** Opens a session. False when another one was chosen while it loaded, which then stays the current one. */
  async function resume(id: string): Promise<boolean> {
    const move = ++moves
    const detail = await client.session(id)
    if (move !== moves) return false
    reset()
    session = detail.session
    const lines = detail.events.flatMap(event => transcript.push(event))
    for (const run of detail.runs) if (!run.finishedAt) transcript.liveRuns.add(run.id)
    say(`Resumed “${detail.session.title}”`, ...(lines.length > REPLAY_LINES ? [`… ${lines.length - REPLAY_LINES} earlier lines are in the browser: /open`] : []))
    show(lines.slice(-REPLAY_LINES))
    refresh()
    follow(id)
    return true
  }

  async function pickSession() {
    const sessions = (await client.sessions()).filter(item => item.status !== "archived")
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
    if (!sessions.length) return say("You have no sessions yet.")
    const choice = await screen.ask("Resume a session", [], sessions.map(item => `${theme.muted(item.lastActiveAt.slice(0, 16).replace("T", " "))}  ${item.title} ${theme.muted(item.status)}`), true)
    if (choice !== null) await resume(sessions[choice].id)
  }

  async function command(line: string) {
    const [name, ...rest] = line.trim().split(/\s+/)
    const argument = rest.join(" ")
    const matches = COMMANDS.filter(item => item.name.startsWith(name))
    const resolved = matches.find(item => item.name === name)?.name ?? (matches.length === 1 ? matches[0].name : name)
    if (resolved === "/help") {
      return screen.print([
        ...COMMANDS.map(item => `  ${theme.accent(item.name.padEnd(10))} ${theme.muted(item.description)}`), "",
        ...["enter to send · \\ then enter, or ctrl-j, for a new line", "esc to interrupt a turn · ↑↓ for earlier messages", "ctrl-c twice, or ctrl-d, to quit"].map(row => `  ${theme.muted(row)}`), "",
      ])
    }
    if (resolved === "/exit" || name === "/quit") return finish()
    if (resolved === "/new" || name === "/clear") { moves++; reset(); return say("Started a new session.") }
    if (resolved === "/resume" || name === "/sessions") return argument ? resume(argument) : pickSession()
    if (resolved === "/rename") {
      if (!session) return say("Send a message first.")
      if (!argument) return say("Give the title after the command: /rename Fix the retry test")
      await client.rename(session.id, argument)
      session = { ...session, title: argument }
      refresh()
      return say(`Renamed to “${argument}”.`)
    }
    if (resolved === "/open") return session ? (openInBrowser(client.sessionUrl(session.id)), say(client.sessionUrl(session.id))) : say("Send a message first.")
    if (resolved === "/browser" || name === "/web") return client.origin ? (openInBrowser(client.origin), say(client.origin)) : say("Sign in first.")
    if (resolved === "/status") {
      return say(`Server: ${client.host}`, `Account: ${options.email}`, `Session: ${session ? client.sessionUrl(session.id) : "none yet"}`,
        `Harness: ${session?.harnessId ?? harnessId ?? "the server default"}`, `Model: ${modelId ?? session?.modelId ?? "the server default"}`)
    }
    if (resolved === "/model") {
      const models = await client.models()
      const choice = argument ? models.indexOf(argument) : await screen.ask("Choose a model", [], models, true)
      if (choice === null) return
      if (choice < 0) return say(`No model named ${argument}. Try /model on its own.`)
      modelId = models[choice]
      refresh()
      return say(`Your next messages use ${modelId}.`)
    }
    if (resolved === "/harness") {
      // A message on its way creates or busies the session, so the choice waits for it.
      await delivering?.catch(() => {})
      const harnesses = await client.harnesses()
      const wanted = argument.toLowerCase()
      const choice = argument ? harnesses.findIndex(item => item.id === wanted || item.name.toLowerCase() === wanted)
        : await screen.ask("Choose a harness", [], harnesses.map(item => `${item.name} ${theme.muted(item.id)}`), true)
      if (choice === null) return
      if (choice < 0) return say(`No harness named ${argument}. Try /harness on its own.`)
      const chosen = harnesses[choice]
      if (!session) {
        harnessId = chosen.id
        refresh()
        return say(`Your new session runs on ${chosen.name}.`)
      }
      if (session.harnessId === chosen.id) return say(`This session already runs on ${chosen.name}.`)
      const source = session.id, move = moves, sent = sends
      const switched = await client.switchHarness(source, { harnessId: chosen.id, modelId })
      const moved = session?.id !== source || move !== moves
      if (switched.id === source && !moved) {
        // A later send still belongs to this session. Preserve its stream, transcript and any rename.
        session = { ...session, harnessId: switched.harnessId, modelId: switched.modelId }
        refresh()
      } else if (moved || sent !== sends || !await resume(switched.id)) return say(`“${switched.title}” now runs on ${chosen.name}. Pick it up with /resume ${switched.id}`)
      return say(`Switched to ${chosen.name}.`)
    }
    say(`Unknown command ${name}. Try /help.`)
  }

  async function submit(text: string) {
    if (text.startsWith("/")) return command(text)
    sends++
    show(transcript.sent(text))
    const sending = delivering = deliver(text).finally(() => { if (delivering === sending) delivering = undefined })
    // /harness also waits on this, so a failure it sees there is not left unhandled.
    sending.catch(() => {})
    try { await sending } catch (error) {
      transcript.unsent(text)
      throw error
    }
    refresh()
  }

  async function deliver(text: string) {
    if (!session) {
      const created = await client.create({ prompt: text, modelId, harnessId })
      session = created.session
      if (created.run) transcript.liveRuns.add(created.run.id)
      follow(session.id)
    } else {
      const { run } = await client.send(session.id, { content: text, modelId })
      if (run && !run.finishedAt) transcript.liveRuns.add(run.id)
    }
  }

  const recent = (await client.sessions().catch(() => [])).filter(item => item.status !== "archived").sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
  process.stdout.write(welcome(theme, { ...options, host: client.host, recent, columns: process.stdout.columns || 80 }).join("\n") + "\n")
  screen.start()
  refresh()
  const stop = () => finish()
  process.on("SIGTERM", stop).on("SIGHUP", stop)
  try {
    if (options.resume) await resume(options.resume).catch(fail)
    if (options.prompt) await submit(options.prompt).catch(fail)
    await finished
  } finally {
    stream?.abort()
    screen.close()
    process.off("SIGTERM", stop).off("SIGHUP", stop)
    if (session) process.stdout.write(`${theme.muted(`Pick this session up again with: moyai --resume ${session.id}`)}\n`)
  }
}
