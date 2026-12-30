import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import { version as packageVersion } from "../package.json"
import { Client, SignedOut, type Me } from "./client"
import { repl } from "./repl"
import { createTheme, lightBackground } from "./theme"
import { BULLET, Transcript } from "./transcript"

const HELP = `Moyai in your terminal.

Usage:
  moyai [prompt]              Open the interactive terminal, optionally with a first message
  moyai -p [prompt]           Send one message, print the reply and exit. Reads the prompt from stdin if piped
  moyai login [address]       Sign in through your browser
  moyai logout                Forget this computer's sign-in
  moyai sessions              List your sessions

Options:
  -r, --resume <session>      Continue a session
  -c, --continue              Continue your most recent session
      --model <id>            Model for the messages you send
      --harness <id>          Harness for a new session
      --verbose               With -p, also print tool activity
  -v, --version
  -h, --help

In the interactive terminal, /ui opens the browser UI without closing the CLI.
MOYAI_URL overrides the saved address. MOYAI_NO_BROWSER=1 prints browser links without opening them.
The sign-in is kept in ~/.config/moyai/cli.json.
`

const client = new Client()
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
// Started from Moyai's launcher, the version is Moyai's release rather than this package's.
const version = process.env.MOYAI_VERSION || packageVersion
const theme = createTheme(interactive && !process.env.NO_COLOR, lightBackground(process.env))

async function question(prompt: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stderr })
  try { return (await reader.question(prompt)).trim() } finally { reader.close() }
}

/** Connects and signs in as needed. `force` starts a new browser sign-in even when one is saved. */
async function signedIn(address?: string, force = false): Promise<Me> {
  if (!address && !client.origin) {
    if (!interactive) throw new Error("Not connected. Run `moyai login <address>`.")
    address = await question("Your Moyai address: ")
  }
  if (address) {
    const problem = await client.connect(address)
    if (problem) throw new Error(problem)
  }
  if (!force) {
    try { return await client.me() } catch (error) { if (!(error instanceof SignedOut)) throw error }
    // The local launcher may request sign-in even when the command's output is piped.
    if (!interactive && process.env.MOYAI_SIGN_IN_PIPED !== "true") throw new SignedOut()
  }
  const done = await client.signIn(url => process.stderr.write(`Opening your browser to sign in to ${client.host}.\nIf it doesn’t open, visit:\n\n  ${theme.accent(url)}\n\nWaiting for you to approve…\n`))
  if (!done) throw new Error("Sign-in timed out. Run `moyai login` to try again.")
  return client.me()
}

async function readStdin(): Promise<string> {
  let text = ""
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk
  return text.trim()
}

/** Sends one message and prints the reply as it arrives. Resolves to the exit code. */
async function print(prompt: string, options: { resume?: string; modelId?: string; harnessId?: string; verbose: boolean }): Promise<number> {
  if (!prompt) throw new Error("Give -p a prompt, or pipe one in.")
  const transcript = new Transcript(createTheme(false), false)
  let sessionId = options.resume
  let runId: string | undefined
  if (sessionId) {
    const detail = await client.session(sessionId)
    for (const event of detail.events) transcript.push(event)
    transcript.sent(prompt)
    runId = (await client.send(sessionId, { content: prompt, modelId: options.modelId })).run?.id
  } else {
    transcript.sent(prompt)
    const created = await client.create({ prompt, modelId: options.modelId, harnessId: options.harnessId })
    sessionId = created.session.id
    runId = created.run?.id
  }
  if (runId) transcript.liveRuns.add(runId)
  const stream = new AbortController()
  let failed = false
  process.once("SIGINT", () => { void client.interrupt(sessionId).finally(() => stream.abort()) })
  for await (const event of client.events(sessionId, transcript.lastSeq, stream.signal)) {
    for (const line of transcript.push(event)) {
      if (line.kind === "error") { failed = true; if (line.text) process.stderr.write(line.text.replace(`${BULLET} `, "") + "\n") }
      else if (line.kind === "assistant") process.stdout.write(line.text.slice(2) + "\n")
      else if (options.verbose) process.stderr.write(line.text + "\n")
    }
    if (!transcript.busy) break
  }
  stream.abort()
  return failed ? 1 : 0
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      print: { type: "boolean", short: "p" }, resume: { type: "string", short: "r" }, continue: { type: "boolean", short: "c" },
      model: { type: "string" }, harness: { type: "string" }, verbose: { type: "boolean" },
      version: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) return process.stdout.write(HELP), 0
  if (values.version) return process.stdout.write(`${version}\n`), 0
  const [first, ...rest] = positionals

  if (first === "login" && rest.length <= 1) {
    const { user } = await signedIn(rest[0], true)
    process.stdout.write(`Signed in to ${client.host} as ${user.email}.\n`)
    return 0
  }
  if (first === "logout" && !rest.length) {
    client.signOut()
    process.stdout.write("Signed out on this computer. Your browser stays signed in.\n")
    return 0
  }
  const { user } = await signedIn()
  if (first === "sessions" && !rest.length) {
    const sessions = (await client.sessions()).filter(session => session.status !== "archived").sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
    for (const session of sessions) process.stdout.write(`${session.id}  ${session.status.padEnd(16)}  ${session.title}\n`)
    return 0
  }

  let resume = values.resume
  if (values.continue && !resume) {
    resume = (await client.sessions()).filter(session => session.status !== "archived").sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))[0]?.id
    if (!resume) throw new Error("You have no session to continue.")
  }
  const prompt = positionals.join(" ")
  if (values.print || !interactive) {
    const piped = process.stdin.isTTY ? "" : await readStdin()
    return print([prompt, piped].filter(Boolean).join("\n\n"), { resume, modelId: values.model, harnessId: values.harness, verbose: Boolean(values.verbose) })
  }
  await repl(client, theme, { prompt: prompt || undefined, resume, modelId: values.model, harnessId: values.harness, name: user.name, email: user.email, version })
  return 0
}

main().then(code => process.exit(code), error => {
  process.stderr.write(`${theme.danger(error instanceof Error ? error.message : String(error))}\n`)
  process.exit(1)
})
