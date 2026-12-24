import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { fakeServer } from "./fake-server"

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

test("starts new sessions with the default saved in session preferences", async t => {
  const { server, run, login } = await setup(t)
  await login()
  const pair = { kind: "pair", harnessId: "pi", modelId: "openai/gpt-6.3-astra", reasoningEffort: "medium" }
  const started = async (preference: Record<string, unknown> | null, ...flags: string[]) => {
    server.state.preference = preference
    const result = await run(["-p", "hello", ...flags])
    assert.equal(result.code, 0, result.stderr)
    const { prompt: _prompt, ...choice } = server.calls.findLast(call => call.method === "POST" && call.path === "/api/sessions")!.body
    return choice
  }
  const saved = { harnessId: "pi", modelId: "openai/gpt-6.3-astra", reasoningEffort: "medium" }
  assert.deepEqual(await started(pair), saved)
  server.state.profiles = { fast: { harnessId: "pi", modelId: "openai/gpt-6.3-astra" } }
  assert.deepEqual(await started({ kind: "profile", id: "fast", reasoningEffort: "medium" }), saved)

  // Flags win, and the rest of the default applies only where it still fits.
  assert.deepEqual(await started(pair, "--model", "anthropic/claude-fable-5"), { harnessId: "pi", modelId: "anthropic/claude-fable-5" })
  assert.deepEqual(await started(pair, "--harness", "codex"), { harnessId: "codex" })
  assert.deepEqual(await started(pair, "--harness", "pi"), saved)

  // Without a usable default the server decides.
  assert.deepEqual(await started(null), {})
  assert.deepEqual(await started({ ...pair, modelId: "openai/retired" }), {})
})
