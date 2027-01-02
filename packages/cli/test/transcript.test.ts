import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session, SessionEvent } from "../src/client"
import { PassThrough } from "node:stream"
import { welcome } from "../src/repl"
import { Screen } from "../src/screen"
import { createTheme, stripAnsi, truncate, width, wrap } from "../src/theme"
import { BULLET, Transcript } from "../src/transcript"
import { TURN } from "./fake-server"

const plain = createTheme(false)
function events(script: { kind: string; payload: Record<string, unknown> }[], runId = "run-1"): SessionEvent[] {
  return script.map(({ kind, payload }, index) => ({ id: `evt-${index}`, sessionId: "sess-1", runId, seq: index + 1, kind, payload, createdAt: "" }) as SessionEvent)
}
const render = (transcript: Transcript, script: Parameters<typeof events>[0]) => events(script).flatMap(event => transcript.push(event)).map(line => line.text)

test("renders a turn the way a coding agent's terminal does", () => {
  const transcript = new Transcript(plain)
  transcript.liveRuns.add("run-1")
  assert.deepEqual(render(transcript, TURN), [
    `${BULLET} I'll check the failing test before changing retry.ts.`,
    "",
    `${BULLET} orchestration__set_session_title`,
    "  ⎿  Done",
    "",
    `${BULLET} Bash(npm test -- retry)`,
    "  ⎿  ✖ retries three times",
    "       expected 3, got 2",
    "     1 failing",
    "",
    `${BULLET} Update Todos`,
    "  ⎿  ☒ Reproduce the failure",
    "     ☐ Fix the retry count",
    "     ☐ Run the tests",
    "",
    `${BULLET} Edit(src/retry.ts)`,
    "  ⎿  Updated src/retry.ts with 1 addition and 1 removal",
    "     - for (let i = 1; i < attempts; i++) {",
    "     + for (let i = 0; i < attempts; i++) {",
    "",
    `${BULLET} Fixed. The loop started at 1, so it ran one attempt short:`,
    "",
    "  • src/retry.ts now counts from 0",
    "  • the retry test passes",
    "",
  ])
  assert.equal(transcript.busy, false)
})

test("keeps the unfinished line of a streaming reply out of the transcript", () => {
  const transcript = new Transcript(plain)
  assert.deepEqual(render(transcript, [{ kind: "assistant_delta", payload: { text: "First line\nSecond" } }]), [`${BULLET} First line`])
  assert.equal(transcript.pending, "  Second")
  assert.equal(transcript.busy, true)
  assert.deepEqual(render(transcript, [{ kind: "assistant_message", payload: { text: "First line\nSecond" } }]), ["  Second", ""])
  assert.equal(transcript.pending, "")
})

test("prints a reply that was never streamed, and a typed message only once", () => {
  const transcript = new Transcript(plain)
  assert.deepEqual(transcript.sent("hello").map(line => line.text), ["> hello ", ""])
  assert.deepEqual(render(transcript, [
    { kind: "user_message", payload: { text: "hello" } },
    { kind: "assistant_message", payload: { text: "Hi there." } },
    { kind: "user_message", payload: { text: "from Slack" } },
    { kind: "error", payload: { message: "No sandbox." } },
  ]), [`${BULLET} Hi there.`, "", "> from Slack ", "", `${BULLET} No sandbox.`, ""])
})

test("tracks approvals until they are decided", () => {
  const transcript = new Transcript(plain)
  render(transcript, [{ kind: "approval_request", payload: { approvalId: "a1", toolName: "Bash", summary: "rm -rf build" } }])
  assert.deepEqual([...transcript.approvals.values()], [{ id: "a1", toolName: "Bash", summary: "rm -rf build" }])
  render(transcript, [{ kind: "approval_decision", payload: { approvalId: "a1" } }])
  assert.equal(transcript.approvals.size, 0)
})

test("measures and wraps colored and wide text", () => {
  const theme = createTheme(true)
  assert.equal(width(theme.accent("日本語 ok")), 9)
  assert.deepEqual(wrap("abcdef", 4), ["abcd", "ef"])
  assert.deepEqual(wrap(theme.accent("abcdef"), 4).map(stripAnsi), ["abcd", "ef"])
  assert.equal(truncate("abcdef", 4), "abc…")
})

test("fits the welcome and brand to the space above the composer", () => {
  const recent = [{ id: "sess-1", title: "fix the retry test", status: "idle", lastActiveAt: "2026-01-01T10:00:00Z" }] as Session[]
  const info = { version: "0.1.0", name: "Ada Lovelace", email: "ada@example.com", host: "moyai.example.com", recent, now: Date.parse("2026-01-01T12:00:00Z") }
  for (const [columns, rows] of [[119, 36], [79, 20], [39, 12], [19, 4], [7, 2]]) {
    for (const theme of [plain, createTheme(true)]) {
      const rendered = welcome(theme, { ...info, columns, rows })
      assert.ok(rendered.length <= rows)
      assert.ok(rendered.every(row => width(row) <= columns))
      assert.ok(rendered.some(row => stripAnsi(row).includes("Moyai")))
    }
  }
  const wide = welcome(plain, { ...info, columns: 119, rows: 36 })
  assert.ok(wide.some(row => row.includes("Welcome back, Ada.")))
  assert.ok(wide.some(row => row.includes("2h ago  fix the retry test")))
  assert.ok(wide.some(row => row.includes("█")))
  assert.ok(welcome(plain, { ...info, columns: 79, rows: 20 }).some(row => row.includes("█")))
})

test("shows the session title under the input, sharing the row with the model", t => {
  const stdin = Object.assign(new PassThrough(), { setRawMode: () => stdin }) as unknown as NodeJS.ReadStream
  let drawn = ""
  const stdout = { columns: 61, write: (text: string) => { drawn += text; return true }, on() {}, off() {} } as unknown as NodeJS.WriteStream
  const screen = new Screen(stdin, stdout, plain, { submit() {}, interrupt() {}, exit() {}, commands: () => [] })
  screen.start()
  t.after(() => screen.close())
  const footer = () => {
    drawn = ""
    screen.render()
    return drawn.replace(/\x1b\[[\d;?]*[A-Za-z]/g, "").split("\r\n").at(-1)
  }

  screen.label = "New session"
  screen.status = "claude-code · anthropic/claude-fable-5"
  assert.equal(footer(), `  New session${" ".repeat(9)}claude-code · anthropic/claude-fable-5`)

  screen.label = "Fix the retry count in the billing worker's backoff loop"
  assert.equal(footer(), "  Fix the retry count in the… claude-code · anthropic/claud…")
})

test("Option+Backspace deletes the word before the cursor, stopping at punctuation", async t => {
  const stdin = Object.assign(new PassThrough(), { setRawMode: () => stdin }) as unknown as NodeJS.ReadStream
  const stdout = { columns: 80, write: () => true, on() {}, off() {} } as unknown as NodeJS.WriteStream
  const screen = new Screen(stdin, stdout, plain, { submit() {}, interrupt() {}, exit() {}, commands: () => [] })
  screen.start()
  t.after(() => screen.close())
  const press = async (keys: string) => {
    stdin.push(keys)
    await new Promise(setImmediate)
    return screen.input
  }

  await press("resume session 6dd4b0ea-efaa-45b0-9878-2d1aa6b42b1e and take")
  for (const step of [
    "resume session 6dd4b0ea-efaa-45b0-9878-2d1aa6b42b1e and ",
    "resume session 6dd4b0ea-efaa-45b0-9878-2d1aa6b42b1e ",
    "resume session 6dd4b0ea-efaa-45b0-9878-",
    "resume session 6dd4b0ea-efaa-45b0-9878",
    "resume session 6dd4b0ea-efaa-45b0-",
    "resume session 6dd4b0ea-efaa-45b0",
    "resume session 6dd4b0ea-efaa-",
    "resume session 6dd4b0ea-efaa",
    "resume session 6dd4b0ea-",
    "resume session 6dd4b0ea",
    "resume session ",
    "resume ",
    "",
  ]) assert.equal(await press("\x1b\x7f"), step)

  await press("fix the bug")
  assert.equal(await press("\x1b[D\x1b[D\x1b[D\x1b\x7f"), "fix bug", "only the text before the cursor is deleted")
  assert.equal(await press("\x7f"), "fixbug", "a plain Backspace still deletes one character")

  screen.input = ""
  screen.cursor = 0
  assert.equal(await press("un cafe\u0301\x1b\x7f"), "un ", "a combining accent goes with its word")
  assert.equal(await press("ok =\u0338\x1b\x7f"), "un ok ", "and with the symbol it marks")
  assert.equal(await press("\x1b\x7f"), "un ")

  const long = "a".repeat(50_000)
  screen.input = `${long}!`
  screen.cursor = screen.input.length
  const started = Date.now()
  assert.equal(await press("\x1b\x7f"), long)
  assert.equal(await press("\x1b\x7f"), "")
  assert.ok(Date.now() - started < 2_000, "a long pasted word is deleted without stalling")
})
