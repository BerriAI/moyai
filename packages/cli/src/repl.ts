import { Client, openInBrowser, type Session } from "./client"
import { Screen } from "./screen"
import { truncate, width, type Theme } from "./theme"
import { BULLET, Transcript, type Line } from "./transcript"

const COMMANDS = [
  { name: "/help", description: "Show commands and shortcuts" },
  { name: "/new", description: "Start a new session" },
  { name: "/resume", description: "Pick up one of your sessions" },
  { name: "/model", description: "Choose the model for your next messages" },
  { name: "/open", description: "Open this session in the browser" },
  { name: "/status", description: "Show the server, account and session" },
  { name: "/exit", description: "Quit" },
]
const REPLAY_LINES = 200

export interface ReplOptions {
  prompt?: string
  resume?: string
  modelId?: string
  harnessId?: string
  email: string
  version: string
}

export function welcome(theme: Theme, host: string, email: string, columns: number): string[] {
  const rows = [
    `${theme.accent("🗿")} Welcome to ${theme.bold("Moyai")}!`, "",
    theme.muted("  /help for help, /resume for your sessions"), "",
    theme.muted(`  server: ${host}`), theme.muted(`  signed in as ${email}`),
  ].map(row => truncate(row, columns - 5))
  const inner = Math.max(...rows.map(width))
  const side = theme.accent("│")
  return [theme.accent(`╭${"─".repeat(inner + 2)}╮`), ...rows.map(row => `${side} ${row}${" ".repeat(inner - width(row))} ${side}`), theme.accent(`╰${"─".repeat(inner + 2)}╯`), ""]
}

/** The interactive terminal: one session at a time, streamed as it happens. */
export async function repl(client: Client, theme: Theme, options: ReplOptions): Promise<void> {
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>()
  let transcript = new Transcript(theme)
  let session: Session | undefined
  let modelId = options.modelId
  let stream: AbortController | undefined
  let asking: string | undefined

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
    screen.status = [session?.harnessId, modelId ?? session?.modelId].filter(Boolean).join(" · ")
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
      }
    })().catch(error => { if (!current.signal.aborted) { fail(error); finish() } })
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
    const matches = COMMANDS.filter(item => item.name.startsWith(name))
    const resolved = matches.find(item => item.name === name)?.name ?? (matches.length === 1 ? matches[0].name : name)
    if (resolved === "/help") {
      return screen.print([
        ...COMMANDS.map(item => `  ${theme.accent(item.name.padEnd(10))} ${theme.muted(item.description)}`), "",
        ...["enter to send · \\ then enter, or ctrl-j, for a new line", "esc to interrupt a turn · ↑↓ for earlier messages", "ctrl-c twice, or ctrl-d, to quit"].map(row => `  ${theme.muted(row)}`), "",
      ])
    }
    if (resolved === "/exit" || name === "/quit") return finish()
    if (resolved === "/new" || name === "/clear") { reset(); return say("Started a new session.") }
    if (resolved === "/resume" || name === "/sessions") return argument ? resume(argument) : pickSession()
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
    try { await deliver(text) } catch (error) {
      transcript.unsent(text)
      throw error
    }
    refresh()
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

  process.stdout.write(welcome(theme, client.host, options.email, (process.stdout.columns || 80)).join("\n") + "\n")
  screen.start()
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
