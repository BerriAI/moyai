import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { stripVTControlCharacters } from "node:util"
import { fakeServer } from "../test/fake-server"

const bin = resolve(import.meta.dirname, "../dist/main.cjs")

async function setup(t: TestContext) {
  const server = await fakeServer()
  const directory = await mkdtemp(join(tmpdir(), "moyai-cli-"))
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })
  /** Runs the CLI without a terminal. `onStderr` sees its output as it arrives. */
  function run(args: string[], onStderr?: (text: string) => void, stdin = "") {
    const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, MOYAI_CONFIG_DIR: directory, MOYAI_NO_BROWSER: "1", MOYAI_URL: "" } })
    let stdout = "", stderr = ""
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk; onStderr?.(stderr) })
    child.stdin.end(stdin)
    return new Promise<{ code: number | null; stdout: string; stderr: string }>(done => child.on("close", code => done({ code, stdout, stderr })))
  }
  async function login() {
    let approved = false
    return run(["login", server.origin], text => {
      const link = /http:\/\/\S+\/desktop\/sign-in\?\S+/.exec(text)?.[0]
      if (link && !approved) { approved = true; void server.approve(link) }
    })
  }
  return { server, directory, run, login }
}

test("signs in through the browser and keeps the sign-in private", async t => {
  const { server, directory, run, login } = await setup(t)
  assert.match((await run(["sessions"])).stderr, /Not connected/)
  const result = await login()
  assert.equal(result.stdout, `Signed in to ${new URL(server.origin).host} as ada@example.com.\n`)
  const saved = JSON.parse(await readFile(join(directory, "cli.json"), "utf8")) as { origin: string; cookies: { name: string }[] }
  assert.equal(saved.origin, server.origin)
  assert.deepEqual(saved.cookies.map(cookie => cookie.name), ["moyai_session"])
  if (process.platform !== "win32") assert.equal((await stat(join(directory, "cli.json"))).mode & 0o777, 0o600)

  await run(["logout"])
  const signedOut = await run(["sessions"])
  assert.equal(signedOut.code, 1)
  assert.match(signedOut.stderr, /signed out/)
})

/** Drives the interactive CLI over pipes without requiring a platform-specific PTY. */
function interactive(t: TestContext, directory: string) {
  const child = spawn(process.execPath, ["-e", `
    Object.assign(process.stdin, { isTTY: true, setRawMode() { return this } })
    Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 40 })
    require(${JSON.stringify(bin)})
  `], { env: { ...process.env, MOYAI_CONFIG_DIR: directory, MOYAI_URL: "", NO_COLOR: "1" } })
  t.after(() => child.kill())
  const chunks = child.stdout[Symbol.asyncIterator]()
  const screen = { output: "" }
  async function until(pattern: RegExp) {
    while (!pattern.test(screen.output)) {
      const next = await chunks.next()
      assert.ok(!next.done, `CLI exited early: ${screen.output}`)
      screen.output += stripVTControlCharacters(String(next.value))
    }
  }
  return { child, screen, until }
}

test("/harness keeps the transcript and stream when a message races the switch reply", { timeout: 10000 }, async t => {
  const { directory, server, login } = await setup(t)
  assert.equal((await login()).code, 0)
  const switching = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  server.state.beforeSwitchReply = () => { switching.resolve(); return release.promise }
  server.state.script = [{ kind: "assistant_message", payload: { text: "First reply" } }]
  t.after(() => release.resolve())
  const { child, screen, until } = interactive(t, directory)
  await until(/No sessions yet/)
  child.stdin.write("hello\r")
  await until(/First reply/)
  child.stdin.write("/harness codex\r")
  await switching.promise
  server.state.script = [{ kind: "assistant_message", payload: { text: "Second reply" } }]
  child.stdin.write("follow up\r")
  await until(/Second reply/)
  release.resolve()
  await until(/Switched to Codex|Pick it up with/)
  child.stdin.write("/status\r")
  await until(/Harness: \S+/)
  assert.match(screen.output, /Harness: codex/)
  server.state.script = [{ kind: "assistant_message", payload: { text: "Third reply" } }]
  child.stdin.write("after switch\r")
  await until(/Third reply/)
  assert.doesNotMatch(screen.output, /Pick it up with/)
  assert.equal(screen.output.match(/First reply/g)?.length, 1)
  assert.equal(server.sessions.size, 1)
  assert.equal(server.calls.filter(call => call.path === "/api/sessions/sess-1/events").length, 1)
})

test("asks about an approval with the owner's full request, even after a failed load, and offers no lasting permission for a test password", { timeout: 10000 }, async t => {
  const { directory, server, login } = await setup(t)
  assert.equal((await login()).code, 0)
  server.state.failApprovals = 1
  server.state.approvals = [
    { id: "a1", status: "pending", toolName: "Type a test password", summary: 'Type "made-up" on http://localhost:4000.' },
    { id: "a2", status: "pending", toolName: "Bash", summary: "npm test" },
  ]
  server.state.script = [{ kind: "approval_request", payload: { approvalId: "a1", toolName: "Type a test password", summary: "Details withheld" } },
    { kind: "approval_request", payload: { approvalId: "a2", toolName: "Bash", summary: "npm test" } }]
  const { child, screen, until } = interactive(t, directory)
  await until(/No sessions yet/)
  child.stdin.write("sign in\r")
  await until(/Type "made-up" on http:\/\/localhost:4000\.[^]*2\. No/)
  assert.match(screen.output, /Try again\./)
  assert.doesNotMatch(screen.output, /Details withheld|don’t ask again/)
  child.stdin.write("1")
  await until(/npm test[^]*don’t ask again[^]*3\. No/)
  while (!server.calls.some(call => call.path === "/api/approvals/a1/decide")) await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(server.calls.find(call => call.path === "/api/approvals/a1/decide")?.body, { approved: true, always: false })
})

test("refuses an address that isn't Moyai", async t => {
  const { run } = await setup(t)
  const result = await run(["login", "http://127.0.0.1:1"])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /Couldn’t reach that address/)
})

test("prints one reply, then continues the same session", async t => {
  const { server, run, login } = await setup(t)
  await login()
  const first = await run(["-p", "fix the retry test", "--model", "openai/gpt-6.3-astra"])
  assert.equal(first.code, 0)
  assert.match(first.stdout, /^I'll check the \*\*failing test\*\* before changing `retry\.ts`\.\n/)
  assert.match(first.stdout, /- the retry test passes\n/)
  assert.doesNotMatch(first.stdout, /npm test/)
  assert.equal(server.calls.find(call => call.method === "POST")?.body.modelId, "openai/gpt-6.3-astra")

  const listed = await run(["sessions"])
  assert.match(listed.stdout, /^sess-1 +idle +Fix retry count\n$/)

  const second = await run(["--continue", "--verbose"], undefined, "and add a test")
  assert.equal(second.code, 0)
  assert.match(second.stderr, /Bash\(npm test -- retry\)/)
  assert.deepEqual(server.calls.at(-2), { method: "POST", path: "/api/sessions/sess-1/messages", body: { content: "and add a test" } })
  assert.equal(server.sessions.size, 1)
})

test("reports a failed turn", async t => {
  const { server, run, login } = await setup(t)
  await login()
  server.state.script = [{ kind: "error", payload: { message: "No free sandbox." } }]
  const result = await run(["-p", "hello"])
  assert.equal(result.code, 1)
  assert.equal(result.stderr, "No free sandbox.\n")
})
