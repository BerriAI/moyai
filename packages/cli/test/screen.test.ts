import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { Screen } from "../src/screen"
import { createTheme, stripAnsi } from "../src/theme"

function terminal(rows = 40) {
  const stdin = Object.assign(new PassThrough(), { setRawMode: () => stdin }) as unknown as NodeJS.ReadStream
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows }) as unknown as NodeJS.WriteStream
  let written = ""
  stdout.on("data", chunk => { written += chunk })
  const screen = new Screen(stdin, stdout, createTheme(false), { submit() {}, interrupt() {}, exit() {}, commands: () => [] })
  screen.start()
  return {
    screen,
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
  // A query long enough to wrap takes a row from the options.
  await press("o".repeat(90))
  // The last frame drawn, up to the hint under the box.
  const frame = (await press("d")).split("esc to cancel").at(-2)!
  assert.doesNotMatch(frame, /word/)
  assert.match(frame, /Search: o+/)
  assert.ok(frame.split("\r\n").length <= 10, frame)
  await press("\x1b")
  assert.equal(await picked, null)
})
