import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { setup } from "../scripts/local/setup.mjs"

/** Runs the first-run questions against a pretend terminal, pressing `keys` one at a time. */
async function answer(keys, { saved, env = { NO_COLOR: "1" } } = {}) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const output = Object.assign(new PassThrough(), { columns: 80 })
  let screen = ""
  output.on("data", chunk => { screen += chunk })
  const done = setup({ input, output, env, file: "/home/someone/.moyai/settings.json", saved })
  for (const key of keys) {
    input.write(key)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { settings: await done, screen: screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "") }
}

test("enter twice keeps the defaults: environment keys, in the browser", async () => {
  const { settings, screen } = await answer(["\r", "\r"])
  assert.deepEqual(settings, { interface: "browser" })
  assert.match(screen, /Welcome to Moyai/)
  assert.match(screen, /✓ Models\s+API keys from your environment/)
})

test("arrow keys and numbers pick a gateway with single sign-on, in the terminal", async () => {
  const { settings } = await answer(["\x1b[B", "\r", ..."localhost:4000", "\r", "1", "2"])
  assert.deepEqual(settings, { gateway: { baseUrl: "http://localhost:4000", signIn: "sso" }, interface: "cli" })
})

test("a gateway key is never shown, and a bad address is asked for again", async () => {
  const { settings, screen } = await answer(["2", ..."not an address", "\r", "\x15", ..."litellm.example.com/v1", "\r", "2", ..."sk-secret", "\r", "\r"])
  assert.deepEqual(settings, { gateway: { baseUrl: "https://litellm.example.com/v1", signIn: "key", apiKey: "sk-secret" }, interface: "browser" })
  assert.match(screen, /doesn’t look like an address/)
  assert.equal(screen.includes("sk-secret"), false)
})

test("running setup again starts from the saved answers and keeps the saved key", async () => {
  const saved = { gateway: { baseUrl: "https://litellm.example.com", signIn: "key", apiKey: "sk-saved" }, interface: "cli" }
  const { settings, screen } = await answer(["\r", "\r", "\r", "\r", "\r"], { saved })
  assert.deepEqual(settings, saved)
  assert.match(screen, /Welcome back/)
})

test("ctrl-c cancels without settings", async () => {
  const { settings, screen } = await answer(["\x1b[B", "\x03"])
  assert.equal(settings, undefined)
  assert.match(screen, /Nothing was saved/)
})

test("a narrow terminal never wraps a line, so redraws leave nothing behind", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const output = Object.assign(new PassThrough(), { columns: 32 })
  let screen = ""
  output.on("data", chunk => { screen += chunk })
  const done = setup({ input, output, env: {}, file: "/home/someone/.moyai/settings.json" })
  for (const key of ["\x1b[B", "\x1b[A", "\x03"]) {
    input.write(key)
    await new Promise(resolve => setImmediate(resolve))
  }
  await done
  const widest = Math.max(...screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "").split("\n").map(line => [...line].length))
  assert.ok(widest <= 31, `a line was ${widest} columns wide`)
})

test("wide characters in an address do not wrap either", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const output = Object.assign(new PassThrough(), { columns: 32 })
  let screen = ""
  output.on("data", chunk => { screen += chunk })
  const done = setup({ input, output, env: {}, file: "/home/someone/.moyai/settings.json" })
  for (const key of ["2", ..."例え".repeat(12), "\x03"]) {
    input.write(key)
    await new Promise(resolve => setImmediate(resolve))
  }
  await done
  const columns = line => [...line].reduce((total, char) => total + (/[例え]/.test(char) ? 2 : 1), 0)
  const rows = screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "").split("\n")
  assert.ok(rows.some(row => row.includes("例え")))
  const widest = Math.max(...rows.map(columns))
  assert.ok(widest <= 31, `a line was ${widest} columns wide`)
})
