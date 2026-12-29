import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { Screen } from "../src/screen"
import { createTheme, stripAnsi, width } from "../src/theme"

function terminal(rows = 40, columns = 80) {
  const rawModes: boolean[] = []
  const stdin = Object.assign(new PassThrough(), { setRawMode(mode: boolean) { rawModes.push(mode); return stdin } }) as unknown as NodeJS.ReadStream
  const stdout = Object.assign(new PassThrough(), { columns, rows }) as unknown as NodeJS.WriteStream
  let written = ""
  stdout.on("data", chunk => { written += chunk })
  const screen = new Screen(stdin, stdout, createTheme(false), { submit() {}, interrupt() {}, exit() {}, commands: () => [] })
  screen.start()
  return {
    screen, rawModes,
    get raw() { return written },
    frame() { return stripAnsi(written.split("\x1b[H").at(-1)!).split("\r\n") },
    resize(columns: number, rows: number) {
      Object.assign(stdout, { columns, rows })
      stdout.emit("resize")
    },
    /** Sends keys, then returns what was drawn since. */
    async press(keys: string) {
      written = ""
      stdin.write(keys)
      await new Promise(resolve => setImmediate(resolve))
      return stripAnsi(written)
    },
  }
}

test("a searchable list offers every option and narrows as you type", async () => {
  const { screen, press } = terminal()
  const models = Array.from({ length: 40 }, (_, index) => `provider/model-${index + 1}`)
  const picked = screen.ask("Choose a model", [], models, true)
  // Down past the first page scrolls the list instead of stopping at nine.
  assert.match(await press("\x1b[B".repeat(20)), /❯ provider\/model-21\b/)
  const narrowed = await press("del-3")
  assert.match(narrowed, /Search: del-3/)
  assert.match(narrowed, /❯ provider\/model-3\b/)
  assert.doesNotMatch(narrowed, /model-21\b/)
  await press("\x1b[B\r")
  assert.equal(await picked, 29)
  screen.close()
})

test("a filter that matches nothing can be undone", async () => {
  const { screen, press } = terminal()
  const picked = screen.ask("Choose a harness", [], ["Claude Code", "Codex"], true)
  assert.match(await press("zz\r"), /Nothing matches/)
  await press("\x7f\x7fdex\r")
  assert.equal(await picked, 1)
  screen.close()
})

test("a short dialog is still answered by number", async () => {
  const { screen, press } = terminal()
  const picked = screen.ask("Tool use", ["Bash"], ["Yes", "Always", "No"])
  await press("3")
  assert.equal(await picked, 2)
  screen.close()
})

test("a long list fits a short terminal", async () => {
  const { screen, press } = terminal(12)
  const picked = screen.ask("Choose a model", [], Array.from({ length: 40 }, (_, index) => `provider/model-${index + 1}`), true)
  const drawn = await press("\x1b[B")
  assert.equal(drawn.match(/provider\/model-/g)?.length, 5)
  assert.ok(drawn.split("\r\n").length <= 12)
  await press("\x1b")
  assert.equal(await picked, null)
  screen.close()
})

test("a streaming reply gives way to a list that would not fit under it", async t => {
  const { screen, press } = terminal(10)
  t.after(() => screen.close())
  screen.pending = "word ".repeat(60)
  screen.setBusy("Writing")
  const picked = screen.ask("Choose a model", [], ["provider/model-1", "provider/model-2", "provider/model-3", "provider/model-4"], true)
  // A long query stays inside the dialog without pushing options off-screen.
  await press("o".repeat(90))
  // The last frame drawn, up to the hint under the box.
  const frame = (await press("d")).split("esc to cancel").at(-2)!
  assert.doesNotMatch(frame, /word/)
  assert.match(frame, /Search: o+/)
  assert.ok(frame.split("\r\n").length <= 10, frame)
  await press("\x1b")
  assert.equal(await picked, null)
})


test("owns the full screen and restores terminal modes exactly once", () => {
  const terminalView = terminal()
  assert.match(terminalView.raw, /\x1b\[\?1049h/)
  assert.match(terminalView.raw, /\x1b\[\?2004h/)
  assert.equal(terminalView.frame().length, 40)
  terminalView.screen.close()
  terminalView.screen.close()
  assert.equal(terminalView.raw.match(/\x1b\[\?1049l/g)?.length, 1)
  assert.match(terminalView.raw, /\x1b\[\?2004l/)
  assert.ok(terminalView.raw.endsWith("\x1b[?25h"))
  assert.deepEqual(terminalView.rawModes, [true, false])
})

test("centers the welcome in the space above the bottom composer and recenters on resize", t => {
  const terminalView = terminal(24, 80)
  t.after(() => terminalView.screen.close())
  terminalView.screen.setWelcome(() => ["MOYAI", "hello"])
  let rows = terminalView.frame()
  assert.equal(rows[9], " ".repeat(37) + "MOYAI")
  assert.equal(rows[21], "> ")
  terminalView.resize(120, 40)
  rows = terminalView.frame()
  assert.equal(rows[17], " ".repeat(57) + "MOYAI")
  assert.equal(rows[37], "> ")
  terminalView.screen.print(["First message"])
  assert.ok(!terminalView.frame().join("\n").includes("MOYAI"))
})

test("keeps the composer fixed and preserves the scrolled position as output arrives", async t => {
  const terminalView = terminal(12)
  t.after(() => terminalView.screen.close())
  const { screen, press } = terminalView
  screen.print(Array.from({ length: 30 }, (_, index) => `message ${index + 1}`))
  assert.equal(terminalView.frame()[0], "message 23")
  assert.equal(terminalView.frame()[9], "> ")
  await press("\x1b[5~")
  const earlier = terminalView.frame().slice(0, 8)
  assert.equal(earlier[0], "message 19")
  screen.print(["message 31"])
  assert.deepEqual(terminalView.frame().slice(0, 8), earlier)
  await press("\x1b[6~\x1b[6~")
  assert.equal(terminalView.frame()[7], "message 31")
  screen.print(["message 32"])
  assert.equal(terminalView.frame()[7], "message 32")
  await press("\x1b[1;5H")
  assert.equal(terminalView.frame()[0], "message 1")
  await press("\x1b[1;5F")
  assert.equal(terminalView.frame()[7], "message 32")
})

test("rewraps the retained transcript when the terminal gets narrower", t => {
  const terminalView = terminal(12, 80)
  t.after(() => terminalView.screen.close())
  terminalView.screen.print(["abcdefghij".repeat(5)])
  terminalView.resize(21, 12)
  assert.deepEqual(terminalView.frame().slice(0, 3), ["abcdefghijabcdefghij", "abcdefghijabcdefghij", "abcdefghij"])
})

test("long prompts and replies keep every row and the input cursor within the terminal", t => {
  const terminalView = terminal()
  t.after(() => terminalView.screen.close())
  const { screen } = terminalView
  screen.input = Array.from({ length: 50 }, (_, index) => `prompt ${index} 日本語`).join("\n")
  screen.cursor = screen.input.length
  screen.pending = "streaming reply ".repeat(150)
  screen.setBusy("Writing")
  for (const [columns, rows] of [[120, 40], [80, 24], [40, 16], [20, 8], [8, 4], [2, 1]]) {
    terminalView.resize(columns, rows)
    const frame = terminalView.frame()
    assert.equal(frame.length, rows)
    assert.ok(frame.every(row => width(row) <= columns - 1), `${columns}x${rows}`)
    const cursor = [...terminalView.raw.matchAll(/\x1b\[(\d+);(\d+)H/g)].at(-1)!
    assert.ok(Number(cursor[1]) >= 1 && Number(cursor[1]) <= rows)
    assert.ok(Number(cursor[2]) >= 1 && Number(cursor[2]) <= columns)
  }
})

test("long approval details can be paged without hiding the selected option", async t => {
  const terminalView = terminal(12, 60)
  t.after(() => terminalView.screen.close())
  const picked = terminalView.screen.ask("Tool use", Array.from({ length: 30 }, (_, index) => `detail ${index + 1}`), ["Yes", "No"])
  assert.match(terminalView.frame().join("\n"), /detail 1\b/)
  await terminalView.press("\x1b[6~".repeat(10))
  const frame = terminalView.frame()
  assert.equal(frame.length, 12)
  assert.match(frame.join("\n"), /detail 30\b/)
  assert.match(frame.join("\n"), /❯ 1\. Yes/)
  await terminalView.press("2")
  assert.equal(await picked, 1)
})
