import { Client, openInBrowser, type Session } from "./client"
import { Screen } from "./screen"
import { truncate, width, type Theme } from "./theme"
import { BULLET, endsRun, Transcript, type Line } from "./transcript"

const COMMANDS: { name: string; description: string; aliases?: string[] }[] = [
  { name: "/help", description: "Show commands and shortcuts" },
  { name: "/new", description: "Start a new session", aliases: ["/clear"] },
  { name: "/resume", description: "Pick up one of your sessions", aliases: ["/sessions"] },
  { name: "/rename", description: "Give this session a title" },
  { name: "/model", description: "Choose the model for your next messages" },
  { name: "/open", description: "Open this session in the browser" },
  { name: "/status", description: "Show the server, account and session" },
  { name: "/exit", description: "Quit", aliases: ["/quit"] },
]

/** The commands a typed prefix could mean. An alias is offered once the prefix no longer fits its command's own name. */
export function completions(prefix: string): { name: string; description: string; command: string }[] {
  return COMMANDS.flatMap(({ name: command, description, aliases = [] }) => {
    const name = [command, ...aliases].find(candidate => candidate.startsWith(prefix))
    return name ? [{ name, description, command }] : []
  })
}
const REPLAY_LINES = 200

export interface ReplOptions {
  prompt?: string
  resume?: string
  modelId?: string
  harnessId?: string
  name: string
  email: string
  version: string
}

// Mo, a small moai: two pixels to a cell, drawn from this grid.
const MO = [
  "....lllll....", "..lllllllll..", ".lllllllllll.", ".bbbbbbbbbbb.", ".bbiwbbbiwbb.", ".bbiibbbiibb.",
  ".bppbbbbbppb.", ".bbbibbbibbb.", ".bbbbiiibbbb.", "..bbbbbbbbb..", "...bbbbbbb...", "...bb...bb...",
]
const INK: Record<string, string> = { l: "#8794ff", b: "#3a4cff", i: "#0b1033", w: "#ffffff", p: "#ff9ecb" }
const SPARKLES = [["✦ ", "  "], ["  ", " ✧"], ["  ", "  "], ["· ", "  "], ["  ", " ✦"], ["  ", "  "]]
const PLAIN_MO = ["  ✦ ╭───────╮  ", "    │ ◕   ◕ │ ✧", "  · │   ‿   │  ", "    ╰─┬───┬─╯ ✦"]

function mascot(theme: Theme): string[] {
  if (!theme.pixels("#ffffff", "")) return PLAIN_MO
  return SPARKLES.map(([before, after], row) => theme.warning(before)
    + [...MO[row * 2]].map((top, column) => theme.pixels(INK[top] ?? "", INK[MO[row * 2 + 1][column]] ?? "")).join("")
    + theme.warning(after))
}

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
    ...mascot(theme), "",
    theme.muted(truncate(email, leftSize)), theme.muted(truncate(`${host} · cloud sandbox`, leftSize)), "",
  ].map(center)
  const heading = (text: string) => theme.bold(theme.accent(text))
  const right = [
    heading("Tips for getting started"), "Describe a task and press enter", "/resume picks up a session, /model switches models",
    "Close the terminal and the session keeps running", theme.muted("─".repeat(Math.max(0, rightSize))), heading("Recent sessions"),
    ...(recent.length ? recent.slice(0, 4).map(session => `${theme.muted(ago(session.lastActiveAt, now).padEnd(8))}${session.title}`) : [theme.muted("No sessions yet")]),
  ].map(row => truncate(row, rightSize))
  const side = theme.accent("│")
  const title = ` ${theme.bold(theme.accent("Moyai"))} ${theme.muted(`v${version}`)} `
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
  let stream: AbortController | undefined
  let asking: string | undefined
  let closed = false
  /** Messages on their way to the server. Quitting waits for them, so it never cuts one off. */
  const sending = new Set<Promise<unknown>>()

  const show = (lines: Line[]) => screen.print(lines.map(line => line.text))
  const say = (...messages: string[]) => screen.print([...messages.map(message => theme.muted(message)), ""])
  const fail = (error: unknown) => {
    const message = theme.danger(error instanceof Error ? error.message : String(error))
    if (closed) process.stderr.write(`${message}\n`)
    else screen.print([`${theme.danger(BULLET)} ${message}`, ""])
  }

  const screen = new Screen(process.stdin, process.stdout, theme, {
    submit: text => void submit(text).catch(fail),
    interrupt: () => { if (session) void client.interrupt(session.id).catch(fail) },
    exit: () => finish(),
    commands: completions,
  })

  function refresh() {
    screen.pending = transcript.pending
    screen.status = [session?.harnessId, modelId ?? session?.modelId].filter(Boolean).join(" · ")
    screen.label = session?.title ?? "New session"
    screen.title(session ? `✳ ${session.title}` : "Moyai")
    screen.setBusy(transcript.busy ? transcript.activity : null)
    screen.render()
    const [approval] = transcript.approvals.values()
    if (!approval || asking === approval.id || screen.dialog) return
    asking = approval.id
    void screen.ask("Tool use", [theme.bold(approval.toolName), ...approval.summary.split("\n").slice(0, 8)],
      ["Yes", "Yes, and don’t ask again for this tool", "No"]).then(async choice => {
      transcript.approvals.delete(approval.id)
      asking = undefined
      await client.decide(approval.id, choice === 0 || choice === 1, choice === 1).catch(fail)
      refresh()
    })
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
    refresh()
  }

  async function resume(id: string) {
    const detail = await client.session(id)
    reset()
    session = detail.session
    const lines = detail.events.flatMap(event => transcript.push(event))
    for (const run of detail.runs) if (!run.finishedAt) transcript.liveRuns.add(run.id)
    say(`Resumed “${detail.session.title}”`, ...(lines.length > REPLAY_LINES ? [`… ${lines.length - REPLAY_LINES} earlier lines are in the browser: /open`] : []))
    show(lines.slice(-REPLAY_LINES))
    refresh()
    follow(id)
  }

  async function pickSession() {
    const sessions = (await client.sessions()).filter(item => item.status !== "archived")
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt)).slice(0, 9)
    if (!sessions.length) return say("You have no sessions yet.")
    const choice = await screen.ask("Resume a session", [], sessions.map(item => `${truncate(item.title, 48)} ${theme.muted(`${item.status} · ${item.lastActiveAt.slice(0, 16).replace("T", " ")}`)}`))
    if (choice !== null) await resume(sessions[choice].id)
  }

  async function command(line: string) {
    const [name, ...rest] = line.trim().split(/\s+/)
    const argument = rest.join(" ")
    const matches = completions(name)
    const resolved = (matches.find(item => item.name === name) ?? (matches.length === 1 ? matches[0] : undefined))?.command ?? name
    if (resolved === "/help") {
      return screen.print([
        ...COMMANDS.map(item => `  ${theme.accent(item.name.padEnd(10))} ${theme.muted(item.description)}`), "",
        ...["enter to send · \\ then enter, or ctrl-j, for a new line", "esc to interrupt a turn · ↑↓ for earlier messages", "ctrl-c twice, or ctrl-d, to quit"].map(row => `  ${theme.muted(row)}`), "",
      ])
    }
    if (resolved === "/exit") return finish()
    if (resolved === "/new") { reset(); return say("Started a new session.") }
    if (resolved === "/resume") return argument ? resume(argument) : pickSession()
    if (resolved === "/rename") {
      if (!session) return say("Send a message first.")
      if (!argument) return say("Give the title after the command: /rename Fix the retry test")
      await client.rename(session.id, argument)
      session = { ...session, title: argument }
      refresh()
      return say(`Renamed to “${argument}”.`)
    }
    if (resolved === "/open") return session ? (openInBrowser(client.sessionUrl(session.id)), say(client.sessionUrl(session.id))) : say("Send a message first.")
    if (resolved === "/status") {
      return say(`Server: ${client.host}`, `Account: ${options.email}`, `Session: ${session ? client.sessionUrl(session.id) : "none yet"}`,
        `Model: ${modelId ?? session?.modelId ?? "the server default"}`)
    }
    if (resolved === "/model") {
      const models = await client.models()
      const choice = argument ? models.indexOf(argument) : await screen.ask("Choose a model", [], models.slice(0, 9))
      if (choice === null) return
      if (choice < 0) return say(`No model named ${argument}. Try /model on its own.`)
      modelId = models[choice]
      refresh()
      return say(`Your next messages use ${modelId}.`)
    }
    say(`Unknown command ${name}. Try /help.`)
  }

  async function submit(text: string) {
    if (text.startsWith("/")) return command(text)
    show(transcript.sent(text))
    const delivery = deliver(text).then(refresh, error => { transcript.unsent(text); fail(error) })
    sending.add(delivery)
    await delivery.finally(() => sending.delete(delivery))
  }

  async function deliver(text: string) {
    if (!session) {
      const created = await client.create({ prompt: text, modelId, harnessId: options.harnessId })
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
    closed = true
    process.off("SIGTERM", stop).off("SIGHUP", stop)
    if (sending.size) {
      process.stdout.write(`${theme.muted("Sending your last message…")}\n`)
      await Promise.allSettled(sending)
    }
    if (session) process.stdout.write(`${theme.muted(`Pick this session up again with: moyai --resume ${session.id}`)}\n`)
  }
}
