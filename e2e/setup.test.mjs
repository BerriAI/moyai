import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { setup } from "../scripts/local/setup.mjs"
import { detectLocalHarnesses } from "../scripts/local/harnesses.mjs"

const stripAnsi = text => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
const width = text => [...stripAnsi(text)].reduce((total, char) => total + (/\p{Mark}|\u200d/u.test(char) ? 0 : /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u.test(char) ? 2 : 1), 0)

/** Each synchronized draw is a separate screen, never a continuation of the previous frame. */
function frames(text) {
  return [...text.matchAll(/\x1b\[\?2026h([\s\S]*?)\x1b\[\?2026l/g)]
    .map(([, frame]) => stripAnsi(frame).split("\r\n"))
}

function terminal({ saved, env = { NO_COLOR: "1" }, columns = 80, rows = 24, isRaw = false,
  commands = { "claude-code": "/native/claude" }, findCommands = () => commands } = {}) {
  const rawModes = []
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw,
    setRawMode(value) { rawModes.push(value); this.isRaw = value },
  })
  const output = Object.assign(new PassThrough(), { columns, rows })
  let written = ""
  output.on("data", chunk => { written += chunk })
  const done = setup({ input, output, env, file: "/home/someone/.moyai/settings.json", saved, findCommands })
  return {
    input, output, done, rawModes,
    get written() { return written },
    get frames() { return frames(written) },
    get frame() { return frames(written).at(-1) },
    async press(keys) {
      for (const key of keys) {
        input.write(key)
        await new Promise(resolve => setImmediate(resolve))
      }
    },
    resize(columns, rows) {
      output.columns = columns
      output.rows = rows
      output.emit("resize")
    },
  }
}

/** Runs the first-run questions against a pretend terminal, pressing `keys` one at a time. */
async function answer(keys, options) {
  const tty = terminal(options)
  await tty.press(keys)
  return { settings: await tty.done, screen: stripAnsi(tty.written), tty }
}

function assertBounded(frame, columns, rows) {
  assert.ok(frame.length <= rows, `drew ${frame.length} rows in a ${rows}-row terminal`)
  assert.equal(frame.length, rows, "the frame should cover the terminal height")
  for (const line of frame) assert.ok(width(line) < columns, `line used ${width(line)} of ${columns} columns: ${line}`)
}

test("native detection follows PATH while excluding Moyai shims and local dependency bins", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moyai-detect-"))
  try {
    const home = join(directory, "moyai"), owned = join(home, "bin")
    const dependencies = join(directory, "node_modules", ".bin")
    const early = join(directory, "early"), native = join(directory, "native")
    for (const path of [owned, dependencies, early, native]) await mkdir(path, { recursive: true })
    const executable = path => writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    await executable(join(owned, "claude"))
    await executable(join(dependencies, "codex"))
    await executable(join(early, "claude-code-acp"))
    await executable(join(early, "codex-acp"))
    await symlink(join(owned, "claude"), join(early, "claude"))
    await writeFile(join(early, "codex"), "not executable", { mode: 0o644 })
    await mkdir(join(early, "agy"))
    for (const command of ["claude", "codex", "agy", "copilot"]) await executable(join(native, command))
    const PATH = [owned, dependencies, early, native].join(delimiter)
    assert.deepEqual(detectLocalHarnesses({ PATH }, home), {
      "claude-code": join(native, "claude"), codex: join(native, "codex"),
      antigravity: join(native, "agy"), copilot: join(native, "copilot"),
    })
    assert.deepEqual(detectLocalHarnesses({ PATH: [owned, dependencies, early].join(delimiter) }, home), {
      "claude-code": undefined, codex: undefined, antigravity: undefined, copilot: undefined,
    })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("an installed CLI keeps its existing setup without requiring a gateway or API key", async () => {
  const { settings, screen } = await answer(["\r", "\r"])
  assert.deepEqual(settings, { harnesses: { "claude-code": { source: "existing" } }, defaultHarness: "claude-code", interface: "cli" })
  assert.match(screen, /Welcome to Moyai/)
  for (const name of ["Claude Code", "Codex", "Antigravity", "GitHub Copilot"]) assert.match(screen, new RegExp(name))
  assert.match(screen, /Installed · login unchecked/)
  assert.match(screen, /█/, "the standard terminal keeps the Moyai logo visible on the agent picker")
  assert.doesNotMatch(screen, /What’s the gateway’s address/)
  assert.doesNotMatch(screen, /How do you want to use Moyai|In the browser|In this terminal/)
})

test("a fresh bundled harness can connect to a gateway with single sign-on", async () => {
  const { settings, screen } = await answer(["\r", "\r", "\r", ..."localhost:4000", "\r", "1"], { commands: {} })
  assert.deepEqual(settings, { harnesses: { "claude-code": { source: "gateway" } }, defaultHarness: "claude-code",
    gateway: { baseUrl: "http://localhost:4000", signIn: "sso" }, interface: "cli" })
  assert.match(screen, /Moyai adapter available/)
  assert.doesNotMatch(screen, /Installed · login/)
})

test("a gateway key is never shown, and a bad address is asked for again", async () => {
  const { settings, screen } = await answer(["\r", "2", "1", ..."not an address", "\r", "\x15", ..."litellm.example.com/v1", "\r", "2", ..."sk-secret", "\r"])
  assert.deepEqual(settings, { harnesses: { "claude-code": { source: "gateway" } }, defaultHarness: "claude-code",
    gateway: { baseUrl: "https://litellm.example.com/v1", signIn: "key", apiKey: "sk-secret" }, interface: "cli" })
  assert.match(screen, /doesn’t look like an address/)
  assert.equal(screen.includes("sk-secret"), false)
})

test("running setup again starts from the saved answers and keeps the saved key", async () => {
  const saved = { harnesses: { "claude-code": { source: "gateway" } }, defaultHarness: "claude-code",
    gateway: { baseUrl: "https://litellm.example.com", signIn: "key", apiKey: "sk-saved" }, interface: "cli" }
  const { settings, screen } = await answer(Array(6).fill("\r"), { saved })
  assert.deepEqual(settings, saved)
  assert.match(screen, /Welcome back/)
})

test("existing and gateway-backed agents can be enabled together with a chosen default", async () => {
  const { settings } = await answer(["\r", "1", "2", "1", ..."localhost:4000", "\r", "1", "2"], {
    commands: { "claude-code": "/native/claude", codex: "/native/codex" },
  })
  assert.deepEqual(settings, { harnesses: { "claude-code": { source: "existing" }, codex: { source: "gateway" } },
    gateway: { baseUrl: "http://localhost:4000", signIn: "sso" }, defaultHarness: "codex", interface: "cli" })
})

test("gateway-backed agents can use environment API keys without an external gateway", async () => {
  const { settings } = await answer(["\r", "2", "\r"], { env: { NO_COLOR: "1", OPENAI_API_KEY: "test-provider-key" } })
  assert.deepEqual(settings, { harnesses: { "claude-code": { source: "gateway" } }, defaultHarness: "claude-code", interface: "cli" })
})

test("an existing-only selection preserves a saved gateway without asking to configure it again", async () => {
  const saved = { harnesses: { "claude-code": { source: "existing" } }, defaultHarness: "claude-code",
    gateway: { baseUrl: "https://litellm.example.com", signIn: "sso" }, interface: "cli" }
  const { settings, screen } = await answer(["\r", "\r"], { saved })
  assert.deepEqual(settings, saved)
  assert.doesNotMatch(screen, /Configure Moyai’s shared model connection/)
})

test("setup replaces a saved browser preference with the CLI entry point without an interface question", async () => {
  const saved = { harnesses: { "claude-code": { source: "existing" } }, defaultHarness: "claude-code", interface: "browser" }
  const { settings, screen } = await answer(["\r", "\r"], { saved })
  assert.deepEqual(settings, { ...saved, interface: "cli" })
  assert.doesNotMatch(screen, /How do you want to use Moyai|In the browser|In this terminal/)
})

test("missing native CLIs stay unavailable until a rescan finds the executable", async () => {
  let commands = {}
  const tty = terminal({ commands, findCommands: () => commands })
  await tty.press(["3"])
  assert.match(tty.frame.join("\n"), /Install agy, then press r/)
  commands = { antigravity: "/native/agy" }
  await tty.press(["r", "3", "1", "\r", "1"])
  assert.deepEqual(await tty.done, { harnesses: { antigravity: { source: "existing" } }, defaultHarness: "antigravity", interface: "cli" })
})

test("a bundled adapter cannot be selected as an already configured native CLI", async () => {
  const tty = terminal({ commands: {} })
  await tty.press(["\r", "1"])
  assert.match(tty.frame.join("\n"), /Install this CLI first/)
  assert.match(tty.frame.join("\n"), /How should Claude Code connect/)
  await tty.press(["\x03"])
  assert.equal(await tty.done, undefined)
})

test("ctrl-c cancels without settings", async () => {
  const { settings, screen } = await answer(["\x1b[B", "\x03"])
  assert.equal(settings, undefined)
  assert.match(screen, /Nothing was saved/)
})

test("each narrow-terminal frame stays within its viewport", async () => {
  const { tty } = await answer(["\x1b[B", "\x1b[A", "\x03"], { columns: 32, rows: 16, env: {} })
  assert.ok(tty.frames.length >= 3)
  for (const frame of tty.frames) assertBounded(frame, 32, 16)
})

test("wide characters in an address do not wrap either", async () => {
  const { tty } = await answer(["\r", "2", "1", ..."例え".repeat(12), "\x03"], { columns: 32, rows: 16, env: {} })
  assert.ok(tty.frames.some(frame => frame.some(row => row.includes("例え"))))
  for (const frame of tty.frames) assertBounded(frame, 32, 16)
})

test("success and cancellation restore the terminal once, including an existing raw mode", async () => {
  for (const keys of [["\r", "\r"], ["\x03"], ["\x04"]]) {
    for (const isRaw of [false, true]) {
      const listeners = ["SIGTERM", "SIGHUP", "exit"].map(signal => process.listenerCount(signal))
      const { tty } = await answer(keys, { isRaw })
      assert.equal(tty.written.split("\x1b[?1049h").length - 1, 1)
      assert.equal(tty.written.split("\x1b[?1049l").length - 1, 1)
      assert.deepEqual(tty.rawModes, [true, isRaw])
      assert.equal(tty.input.isRaw, isRaw)
      assert.equal(tty.input.listenerCount("keypress"), 0)
      assert.equal(tty.output.listenerCount("resize"), 0)
      assert.deepEqual(["SIGTERM", "SIGHUP", "exit"].map(signal => process.listenerCount(signal)), listeners)
      assert.ok(tty.written.indexOf("\x1b[?1049l") < tty.written.indexOf(keys[0] === "\r" ? "You’re set." : "Setup cancelled."), "show the final summary after returning to the normal terminal")
    }
  }
})

test("setup stays bounded at desktop, standard and split-pane sizes, with and without color", async () => {
  for (const env of [{}, { NO_COLOR: "1" }, { COLORFGBG: "0;15" }]) {
    for (const [columns, rows] of [[120, 40], [80, 24], [40, 16], [20, 8]]) {
      const tty = terminal({ columns, rows, env })
      try {
        assertBounded(tty.frame, columns, rows)
        assert.match(tty.frame.join("\n"), /❯ 1\./)
        await tty.press(["\x1b[B"])
        assertBounded(tty.frame, columns, rows)
        assert.match(tty.frame.join("\n"), /❯ 2\./)
        await tty.press(["\r", "2", "1", ..."localhost:4000"])
        assertBounded(tty.frame, columns, rows)
        assert.match(tty.frame.join("\n"), /❯ .*4000/, "the active input tail must remain visible")
      } finally {
        await tty.press(["\x03"])
        await tty.done
      }
      if (env.NO_COLOR) assert.doesNotMatch(tty.written, /\x1b\[(?!0m)[\d;]*m/, "NO_COLOR must suppress color and emphasis")
      else assert.match(tty.written, /\x1b\[38;2;/)
    }
  }
})

test("pending prompts recenter on resize without losing the selection or typed address", async () => {
  const tty = terminal({ columns: 120, rows: 40 })
  try {
    const selected = () => tty.frame.findIndex(row => row.includes("❯ 1."))
    const before = tty.frame[selected()].indexOf("❯")
    const beforeRow = selected()
    tty.resize(160, 50)
    assertBounded(tty.frame, 160, 50)
    assert.equal(tty.frame[selected()].indexOf("❯") - before, 20, "horizontal growth adds equal margins")
    assert.equal(selected() - beforeRow, 5, "vertical growth adds equal margins")
    await tty.press(["\x1b[B"])
    tty.resize(40, 16)
    assertBounded(tty.frame, 40, 16)
    assert.match(tty.frame.join("\n"), /❯ 2\./)
    await tty.press(["\r", "2", "1", ..."localhost:4000"])
    tty.resize(20, 8)
    assertBounded(tty.frame, 20, 8)
    assert.match(tty.frame.join("\n"), /❯ .*4000/)
    tty.resize(80, 24)
    assertBounded(tty.frame, 80, 24)
    assert.match(tty.frame.join("\n"), /❯ localhost:4000/)
    await tty.press(["\r", "1"])
    assert.deepEqual(await tty.done, { harnesses: { "claude-code": { source: "gateway" } }, defaultHarness: "claude-code",
      gateway: { baseUrl: "http://localhost:4000", signIn: "sso" }, interface: "cli" })
  } finally {
    if (tty.output.listenerCount("resize")) { await tty.press(["\x03"]); await tty.done }
  }
})

test("completed answers appear once while the next question is pending", async () => {
  const tty = terminal({ columns: 120, rows: 40 })
  try {
    await tty.press(["\r"])
    const modelRows = tty.frame.filter(row => /✓ Agents\s+Claude Code/.test(row))
    assert.equal(modelRows.length, 1, "avoid repeating the same answer in the introduction and question area")
  } finally {
    await tty.press(["\x03"])
    await tty.done
  }
})
