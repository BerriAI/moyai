import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer, get } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"

// Set MOYAI_LAUNCHER to run these against an installed package instead of this checkout.
const launcher = process.env.MOYAI_LAUNCHER || "scripts/local/index.mjs"
const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

/** A model provider that answers every request with the word "pong". */
async function provider(t, { computerSearch = false } = {}) {
  const keys = new Set()
  const paths = new Set()
  const tools = new Set()
  const references = new Set()
  const requests = []
  let searched = false
  const server = createServer(async (req, res) => {
    keys.add(req.headers["x-api-key"])
    paths.add(req.url.split("?")[0])
    let body = ""
    for await (const chunk of req) body += chunk
    const request = body ? JSON.parse(body) : {}
    if (req.method !== "GET") requests.push(request)
    for (const tool of request.tools ?? []) tools.add(tool.name)
    const collect = value => {
      if (!value || typeof value !== "object") return
      if (value.type === "tool_reference" && typeof value.tool_name === "string") references.add(value.tool_name)
      for (const nested of Object.values(value)) collect(nested)
    }
    collect(request.messages)
    if (req.method === "GET") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-test" }] }))
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    const search = request.tools?.find(tool => tool.name === "ToolSearch")
    if (computerSearch && !searched && search) {
      searched = true
      return res.end([
        event("message_start", { message: { id: "msg_discovery", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
        event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "computer_discovery", name: "ToolSearch", input: {} } }),
        event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ query: "select:mcp__computer__desktop,mcp__computer__capture" }) } }),
        event("content_block_stop", { index: 0 }),
        event("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }),
        event("message_stop", {}),
      ].join(""))
    }
    res.end([
      event("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "pong" } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
      event("message_stop", {}),
    ].join(""))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}`, keys, paths, tools, references, requests, get searched() { return searched } }
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const { port } = probe.address()
  probe.close()
  return port
}

test("npm run moyai runs a real harness turn in a local sandbox", { timeout: 180_000 }, async (t) => {
  const model = await provider(t)
  const home = mkdtempSync(join(tmpdir(), "moyai-local-"))
  const port = await freePort()
  const start = performance.now()
  const child = spawn(process.execPath, [launcher], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(port), ANTHROPIC_API_KEY: "provider-key", ANTHROPIC_BASE_URL: model.url },
    stdio: ["ignore", "pipe", "inherit"],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, "exit")
    }
    // A stopping runner may still be writing its compile cache.
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const lines = createInterface({ input: child.stdout })
  let origin
  for await (const line of lines) {
    if (line.startsWith("Open ")) {
      origin = line.slice(5)
      break
    }
  }
  assert.equal(origin, `http://127.0.0.1:${port}`)
  t.diagnostic(`Listening in ${Math.round(performance.now() - start)} ms`)

  const page = await fetch(origin)
  assert.match(await page.text(), /<div id="root">/)
  // Sign-in is off, so another site's page must not be able to start work on this machine.
  // fetch refuses to send these headers, as a browser page would.
  const status = async headers => (await once(get(`${origin}/api/sessions`, { headers }), "response"))[0].statusCode
  assert.equal(await status({ origin: "https://example.com" }), 403)
  assert.equal(await status({ host: "example.com" }), 403)
  assert.equal(await status({ origin }), 200)

  const { models } = await (await fetch(`${origin}/api/models`)).json()
  assert.deepEqual(models.map(({ id }) => id), ["claude-test"])

  const created = await fetch(`${origin}/api/sessions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "ping", harnessId: "claude-code", modelId: "claude-test", operationKey: "op-e2e" }),
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { session } = await created.json()
  let detail
  for (;;) {
    detail = await (await fetch(`${origin}/api/sessions/${session.id}`)).json()
    if (["completed", "failed", "interrupted"].includes(detail.runs[0]?.status)) break
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.equal(detail.runs[0].status, "completed", detail.runs[0].error)
  assert.equal(detail.runs[0].harnessId, "claude-code")
  assert.match(detail.events.findLast(({ kind }) => kind === "assistant_message").payload.text, /pong/)

  // Pausing saves a checkpoint and stops the runner. The session folder stays and is
  // the workspace, so resuming must not replace it with the older checkpoint.
  const kept = join(home, "sessions", session.id, "after-pause.txt")
  const paused = await fetch(`${origin}/api/sessions/${session.id}/checkpoint`, { method: "POST" })
  assert.equal(paused.status, 200, await paused.clone().text())
  writeFileSync(kept, "only on this machine")
  const resumed = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "ping again", operationKey: "op-e2e-2" }),
  })
  assert.ok(resumed.ok, await resumed.clone().text())
  for (;;) {
    detail = await (await fetch(`${origin}/api/sessions/${session.id}`)).json()
    if (detail.runs.length === 2 && detail.runs.every(run => ["completed", "failed", "interrupted"].includes(run.status))) break
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.deepEqual(detail.runs.map(run => run.status), ["completed", "completed"], JSON.stringify(detail.runs.map(run => run.error)))
  assert.equal(readFileSync(kept, "utf8"), "only on this machine")
  // The harness only ever held the launcher's per-run token; the provider saw the real key.
  assert.deepEqual([...model.keys], ["provider-key"])
})

test("npm run moyai uses the saved gateway and terminal interface", { timeout: 180_000 }, async (t) => {
  const model = await provider(t, { computerSearch: true })
  const home = mkdtempSync(join(tmpdir(), "moyai-local-"))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  writeFileSync(join(home, "settings.json"), JSON.stringify({ interface: "cli", gateway: { baseUrl: model.url, apiKey: "gateway-key" } }))
  chmodSync(join(home, "settings.json"), 0o644)
  const child = spawn(process.execPath, [launcher, "-p", "ping", "--harness", "claude-code", "--model", "claude-test"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(await freePort()), MOYAI_COMPUTER_ENABLED: "false" },
    stdio: ["ignore", "pipe", "inherit"],
  })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
  const [code] = await once(child, "exit")
  assert.equal(code, 0, output)
  assert.match(output, /pong/)
  assert.equal(model.searched, true)
  assert.ok(![...model.tools, ...model.references].some(name => name.startsWith("mcp__computer__")), "an explicit disable must withhold computer tools")
  // The saved address is the gateway itself, so the launcher adds the API prefix.
  assert.deepEqual([...model.paths].sort(), ["/model/info", "/v1/messages"])
  assert.equal(statSync(home).mode & 0o777, 0o700)
  // The settings hold the gateway key, so the launcher makes them private again.
  assert.equal(statSync(join(home, "settings.json")).mode & 0o777, 0o600)
})

test("local chats survive graceful and abrupt launcher restarts and continue in the CLI", { timeout: 120_000 }, async t => {
  const model = await provider(t)
  const home = mkdtempSync(join(tmpdir(), "moyai-local-persistence-"))
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const children = new Set()
  const stop = async (child, signal = "SIGTERM") => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, "exit")
    child.kill(signal)
    await exited
  }
  t.after(async () => {
    for (const child of children) await stop(child)
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const launch = (surface, args = []) => {
    writeFileSync(join(home, "settings.json"), JSON.stringify({ interface: surface, gateway: { baseUrl: model.url, apiKey: "gateway-key" } }))
    const child = spawn(process.execPath, [launcher, ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(port), MOYAI_COMPUTER_ENABLED: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    children.add(child)
    let errors = ""
    child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk })
    return { child, errors: () => errors }
  }
  const print = async (...args) => {
    const { child, errors } = launch("cli", ["-p", ...args])
    let output = ""
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
    const [code] = await once(child, "exit")
    assert.equal(code, 0, errors() + output)
    assert.match(output, /pong/)
  }
  const browser = async () => {
    const { child, errors } = launch("browser")
    for await (const line of createInterface({ input: child.stdout })) {
      if (line === `Open ${origin}`) return child
    }
    assert.fail(`Local launcher exited before listening: ${errors()}`)
  }
  const read = async path => {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }

  await print("first persistent message", "--harness", "claude-code", "--model", "claude-test")
  let child = await browser()
  const listed = await read("/api/sessions")
  assert.equal(listed.sessions.length, 1, "the completed CLI chat must remain after its launcher exits")
  const { id } = listed.sessions[0]
  const initial = await read(`/api/sessions/${id}`)
  assert.equal(initial.runs.length, 1)
  assert.equal(initial.runs[0].status, "completed")
  assert.ok(initial.session.nativeSessionId)
  assert.ok(initial.events.some(event => event.kind === "user_message" && event.payload.text === "first persistent message"))
  assert.ok(initial.events.some(event => event.kind === "assistant_message" && /pong/.test(event.payload.text)))
  const kept = join(home, "sessions", id, "keep-across-restarts.txt")
  writeFileSync(kept, "local workspace survives")

  const renamed = await fetch(`${origin}/api/sessions/${id}`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Remember this local chat" }),
  })
  assert.equal(renamed.status, 200, await renamed.clone().text())
  // This launch has only read history and changed a title: no runner is alive to orphan.
  // Kill immediately after the write is acknowledged, without a graceful store flush.
  await stop(child, "SIGKILL")
  child = await browser()
  const restored = await read(`/api/sessions/${id}`)
  assert.equal(restored.session.title, "Remember this local chat")
  assert.deepEqual(restored.events, initial.events)
  assert.deepEqual(restored.runs, initial.runs)
  assert.equal((await read("/api/sessions")).sessions[0].id, id)
  await stop(child)

  const priorRequests = model.requests.length
  await print("second persistent message", "--continue")
  child = await browser()
  const resumed = await read(`/api/sessions/${id}`)
  assert.equal((await read("/api/sessions")).sessions.length, 1, "--continue must use the original chat")
  assert.deepEqual(resumed.runs.map(run => run.status), ["completed", "completed"])
  assert.equal(resumed.session.nativeSessionId, initial.session.nativeSessionId)
  assert.ok(model.requests.slice(priorRequests).some(request => {
    const messages = JSON.stringify(request.messages)
    return request.tools?.length && messages.includes("first persistent message") && messages.includes("second persistent message")
  }), "the resumed harness must send the previous conversation to the model")
  assert.ok(resumed.events.some(event => event.kind === "user_message" && event.payload.text === "second persistent message"))
  assert.equal(resumed.events.filter(event => event.kind === "assistant_message" && /pong/.test(event.payload.text)).length, 2)
  assert.equal(readFileSync(kept, "utf8"), "local workspace survives")
  await stop(child)
})

test("local macOS harness discovers computer tools without opening the native helper", { skip: process.platform !== "darwin", timeout: 60_000 }, async t => {
  const model = await provider(t, { computerSearch: true })
  const home = mkdtempSync(join(tmpdir(), "moyai-local-computer-"))
  writeFileSync(join(home, "settings.json"), JSON.stringify({ interface: "cli", gateway: { baseUrl: model.url, apiKey: "gateway-key" } }))
  const child = spawn(process.execPath, [launcher, "-p", "ping", "--harness", "claude-code", "--model", "claude-test"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(await freePort()) },
    stdio: ["ignore", "pipe", "inherit"],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit") }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
  const [code] = await once(child, "exit")
  assert.equal(code, 0, output)
  assert.match(output, /pong/)
  // ToolSearch loads Claude's deferred MCP tools; the fake model never calls either native tool.
  assert.equal(model.searched, true)
  const discovered = new Set([...model.tools, ...model.references])
  assert.ok(discovered.has("mcp__computer__desktop"), JSON.stringify([...discovered]))
  assert.ok(discovered.has("mcp__computer__capture"), JSON.stringify([...discovered]))
})

test("npm run moyai signs in at a saved gateway without a key", { timeout: 60_000 }, async (t) => {
  // A gateway that offers hosted sign-in, as LiteLLM does.
  const gateway = createServer((req, res) => {
    const issuer = `http://127.0.0.1:${gateway.address().port}`
    const reply = body => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
    if (req.url === "/.well-known/litellm-cli-auth") {
      return reply({ issuer, resource: issuer, authorization_endpoint: `${issuer}/authorize`, dpop_signing_alg_values_supported: ["ES256"], code_challenge_methods_supported: ["S256"] })
    }
    if (req.url === "/register") return reply({ client_id: "local-moyai" })
    res.writeHead(404).end()
  }).listen(0, "127.0.0.1")
  await once(gateway, "listening")
  t.after(() => gateway.close())
  const home = mkdtempSync(join(tmpdir(), "moyai-local-"))
  writeFileSync(join(home, "settings.json"), JSON.stringify({ interface: "browser", gateway: { baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, signIn: "sso" } }))
  // A secret left readable by others, and a cluster's sign-in registration, must not carry over.
  writeFileSync(join(home, "session-secret"), "s".repeat(64), { mode: 0o644 })
  chmodSync(join(home, "session-secret"), 0o644)
  const port = await freePort()
  const child = spawn(process.execPath, [launcher], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(port), MOYAI_GATEWAY_LOGIN_REGISTRATION: JSON.stringify({ issuer: "https://cluster.example.com" }) },
    stdio: ["ignore", "pipe", "inherit"],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, "exit")
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  for await (const line of createInterface({ input: child.stdout })) if (line.startsWith("Open ")) break
  const origin = `http://127.0.0.1:${port}`
  assert.equal(statSync(join(home, "session-secret")).mode & 0o777, 0o600)
  // The gateway returns to 127.0.0.1, so a page opened as localhost moves there before signing in.
  const moved = await new Promise((resolve, reject) => get({ host: "127.0.0.1", port, path: "/?from=localhost", headers: { host: `localhost:${port}` } }, resolve).on("error", reject))
  moved.resume()
  assert.equal(moved.statusCode, 302)
  assert.equal(moved.headers.location, `${origin}/?from=localhost`)
  // Nothing works before signing in, and signing in goes to the gateway with no key anywhere.
  assert.equal((await fetch(`${origin}/api/sessions`)).status, 401)
  assert.equal((await fetch(`${origin}/api/me`)).status, 401)
  const config = await fetch(`${origin}/api/auth/config`)
  assert.equal(config.status, 200)
  const auth = await config.json()
  assert.equal(auth.mode, "litellm")
  assert.equal(auth.localWorkspace, true)
  assert.equal(auth.setupRequired, false)
  assert.equal(auth.ssoSignIn, true)
  const start = await fetch(`${origin}/api/auth/litellm/start`, { method: "POST" })
  assert.equal(start.status, 200, await start.clone().text())
  const authorize = new URL((await start.json()).url)
  assert.equal(authorize.origin + authorize.pathname, `http://127.0.0.1:${gateway.address().port}/authorize`)
  assert.equal(authorize.searchParams.get("client_id"), "local-moyai")
  assert.equal(authorize.searchParams.get("redirect_uri"), `${origin}/auth/litellm/callback`)
  assert.equal(readFileSync(join(home, "settings.json"), "utf8").includes("apiKey"), false)
})

test("local SSO grants and chat ownership survive a launcher restart", { timeout: 60_000 }, async t => {
  let exchanges = 0
  const gateway = createServer(async (req, res) => {
    const issuer = `http://127.0.0.1:${gateway.address().port}`
    const reply = body => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
    if (req.url === "/.well-known/litellm-cli-auth") return reply({
      issuer, resource: issuer, authorization_endpoint: `${issuer}/authorize`,
      dpop_signing_alg_values_supported: ["ES256"], code_challenge_methods_supported: ["S256"],
    })
    if (req.url === "/register") return reply({ client_id: "local-persistence" })
    if (req.url === "/token") {
      let body = ""
      for await (const chunk of req) body += chunk
      const code = new URLSearchParams(body).get("code")
      exchanges++
      return reply({
        access_token: `test-access-${code}`, refresh_token: `test-refresh-${code}`, token_type: "Bearer", expires_in: 3600,
        user_id: code, user_email: `${code}@example.test`, user_alias: code, user_role: "internal_user", team_id: "test-team",
      })
    }
    if (req.url === "/model/info") return reply({ data: [{ model_name: "claude-test" }] })
    res.writeHead(404).end()
  }).listen(0, "127.0.0.1")
  await once(gateway, "listening")
  const home = mkdtempSync(join(tmpdir(), "moyai-local-sso-persistence-"))
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const cli = process.env.MOYAI_LAUNCHER
    ? join(dirname(realpathSync(launcher)), "cli.cjs") : "interfaces/cli/dist/main.cjs"
  if (!process.env.MOYAI_LAUNCHER) {
    const built = spawnSync(process.execPath, ["build.mjs"], { cwd: "interfaces/cli", encoding: "utf8" })
    assert.equal(built.status, 0, built.stderr)
  }
  const cliEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_URL: origin,
    MOYAI_CONFIG_DIR: join(home, "cli"), MOYAI_NO_BROWSER: "1",
  }
  writeFileSync(join(home, "settings.json"), JSON.stringify({ interface: "browser", gateway: { baseUrl: `http://127.0.0.1:${gateway.address().port}`, signIn: "sso" } }))
  let child
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, "exit")
    child.kill()
    await exited
  }
  t.after(async () => {
    await stop()
    gateway.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const start = async () => {
    child = spawn(process.execPath, [launcher], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(port), MOYAI_COMPUTER_ENABLED: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let errors = ""
    child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk })
    for await (const line of createInterface({ input: child.stdout })) if (line === `Open ${origin}`) return
    assert.fail(`Local launcher exited before listening: ${errors}`)
  }
  const login = async code => {
    const begin = await fetch(`${origin}/api/auth/litellm/start`, { method: "POST" })
    assert.equal(begin.status, 200, await begin.clone().text())
    const state = new URL((await begin.json()).url).searchParams.get("state")
    const flow = begin.headers.getSetCookie().map(value => value.split(";")[0]).join("; ")
    const callback = await fetch(`${origin}/auth/litellm/callback?${new URLSearchParams({ state, code })}`, {
      headers: { cookie: flow }, redirect: "manual",
    })
    assert.equal(callback.status, 303)
    assert.equal(callback.headers.get("location"), "/")
    const cookie = callback.headers.getSetCookie().map(value => value.split(";")[0]).find(value => value.startsWith("moyai_session="))
    assert.ok(cookie)
    return cookie
  }
  const read = async (path, cookie) => {
    const response = await fetch(origin + path, { headers: { cookie } })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }

  await start()
  const firstCookie = await login("first-user")
  const first = await read("/api/me", firstCookie)
  // Approve the actual encrypted browser-to-CLI handoff using this browser's
  // existing cookie. Neither handing it off nor opening /ui should create a grant.
  const terminal = spawn(process.execPath, [cli, "login"], { env: cliEnv, stdio: ["ignore", "pipe", "pipe"] })
  const terminalExit = once(terminal, "exit")
  t.after(() => { if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill() })
  let terminalOutput = "", terminalError = ""
  terminal.stdout.setEncoding("utf8").on("data", chunk => { terminalOutput += chunk })
  terminal.stderr.setEncoding("utf8").on("data", chunk => { terminalError += chunk })
  let signInUrl
  for await (const line of createInterface({ input: terminal.stderr })) {
    if (line.trim().startsWith(`${origin}/desktop/sign-in?`)) signInUrl = new URL(line.trim())
    if (line.includes("Waiting for you to approve")) break
  }
  assert.ok(signInUrl, terminalError)
  const handoff = await fetch(`${origin}/api/auth/desktop`, {
    method: "POST", headers: { cookie: firstCookie, "content-type": "application/json" },
    body: JSON.stringify(Object.fromEntries(signInUrl.searchParams)),
  })
  assert.equal(handoff.status, 200, await handoff.clone().text())
  assert.equal((await fetch((await handoff.json()).url)).status, 200)
  assert.equal((await terminalExit)[0], 0, terminalError)
  assert.match(terminalOutput, /Signed in/)
  const terminalCookie = JSON.parse(readFileSync(join(home, "cli/cli.json"), "utf8")).cookies
    .map(({ name, value }) => `${name}=${value}`).join("; ")
  assert.equal(terminalCookie, firstCookie)
  assert.equal((await read("/api/me", firstCookie)).user.id, first.user.id, "handoff keeps the browser signed in")
  const created = await fetch(`${origin}/api/sessions`, {
    method: "POST", headers: { cookie: firstCookie, "content-type": "application/json" },
    body: JSON.stringify({ title: "Private local SSO chat", harnessId: "claude-code", modelId: "claude-test" }),
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { session } = await created.json()
  assert.equal(session.userId, first.user.id)
  await stop()
  await start()
  const restored = await read("/api/me", firstCookie)
  assert.equal(restored.user.id, first.user.id)
  assert.equal(restored.directoryId, first.directoryId)
  assert.equal(exchanges, 1, "the saved gateway grant must work without signing in again")
  assert.deepEqual((await read("/api/sessions", firstCookie)).sessions.map(item => item.id), [session.id])
  assert.equal((await read(`/api/sessions/${session.id}`, firstCookie)).session.title, "Private local SSO chat")
  const listInCli = async () => {
    const command = spawn(process.execPath, [cli, "sessions"], { env: cliEnv, stdio: ["ignore", "pipe", "pipe"] })
    let output = "", errors = ""
    command.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
    command.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk })
    const [code] = await once(command, "exit")
    return { code, output, errors }
  }
  for (let open = 0; open < 2; open++) {
    const listed = await listInCli()
    assert.equal(listed.code, 0, listed.errors)
    assert.ok(listed.output.includes(session.id))
    assert.equal(listed.errors, "")
    // This is the identity check the web UI makes whenever /ui opens it.
    assert.equal((await read("/api/me", firstCookie)).user.id, first.user.id)
  }
  assert.equal(exchanges, 1, "CLI restarts and browser opens must reuse the same grant")

  const secondCookie = await login("second-user")
  assert.notEqual((await read("/api/me", secondCookie)).user.id, first.user.id)
  assert.deepEqual((await read("/api/sessions", secondCookie)).sessions, [])
  assert.equal((await fetch(`${origin}/api/sessions/${session.id}`, { headers: { cookie: secondCookie } })).status, 404)

  assert.equal((await fetch(`${origin}/api/auth/logout`, { method: "POST", headers: { cookie: firstCookie } })).status, 200)
  await stop()
  await start()
  assert.equal((await fetch(`${origin}/api/me`, { headers: { cookie: firstCookie } })).status, 401)
  const signedOut = await listInCli()
  assert.equal(signedOut.code, 1)
  assert.match(signedOut.errors, /signed out/i)
  assert.equal((await read("/api/me", secondCookie)).user.id === first.user.id, false)
  assert.equal(exchanges, 2, "a saved cookie must not silently revive a logged-out grant")
})

test("npm run moyai signs in for a piped terminal command", { timeout: 60_000 }, async (t) => {
  const gateway = createServer((req, res) => {
    const issuer = `http://127.0.0.1:${gateway.address().port}`
    const reply = body => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
    if (req.url === "/.well-known/litellm-cli-auth") {
      return reply({ issuer, resource: issuer, authorization_endpoint: `${issuer}/authorize`, dpop_signing_alg_values_supported: ["ES256"], code_challenge_methods_supported: ["S256"] })
    }
    if (req.url === "/register") return reply({ client_id: "local-moyai" })
    res.writeHead(404).end()
  }).listen(0, "127.0.0.1")
  await once(gateway, "listening")
  t.after(() => gateway.close())
  const home = mkdtempSync(join(tmpdir(), "moyai-local-"))
  writeFileSync(join(home, "settings.json"), JSON.stringify({ interface: "cli", gateway: { baseUrl: `http://127.0.0.1:${gateway.address().port}`, signIn: "sso" } }))
  // No browser can open here; the sign-in address on stderr shows the launcher asked for one.
  const child = spawn(process.execPath, [launcher, "-p", "ping"], {
    env: { PATH: "/nonexistent", HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(await freePort()) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, "exit")
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
  for await (const line of createInterface({ input: child.stderr })) if (line.includes("Waiting for you to approve")) break
  child.kill()
  const [code] = await once(child, "exit")
  assert.equal(code, 0)
  // Sign-in messages stay off the output a pipe reads.
  assert.equal(output, "")

  // The terminal app decides when to sign in, so commands that need no server run without one.
  const version = spawnSync(process.execPath, [launcher, "--version"], {
    env: { PATH: "/nonexistent", HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(await freePort()) }, encoding: "utf8", timeout: 30_000,
  })
  assert.equal(version.status, 0, version.stderr)
  // A release, a checkout's place past one, or "dev" when there is no git to ask.
  assert.match(version.stdout, /^(\d+\.\d+\.\d+\S*|dev)\n$/)
})

test("npm run moyai points an unconfigured noninteractive launch to setup", t => {
  const home = mkdtempSync(join(tmpdir(), "moyai-unconfigured-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, [launcher], { env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home }, encoding: "utf8", timeout: 30_000 })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--setup to connect an existing agent, an AI gateway, or provider API keys/)
})

test("the npm package holds everything the server and runner load", { skip: !process.env.MOYAI_LAUNCHER }, async () => {
  const dist = dirname(realpathSync(launcher))
  const env = { PATH: process.env.PATH, HOME: process.env.HOME }
  const helper = spawnSync(process.execPath, [join(dist, "oidc-cli.js")], { env, encoding: "utf8", timeout: 30_000 })
  assert.equal(helper.status, 1)
  assert.match(helper.stderr, /moyai-oidc token/)
  // Loaded only when a 1Password connection is used, so nothing else would notice it missing.
  assert.ok(createRequire(join(dist, "server.mjs")).resolve("@1password/sdk"))
  const ocu = dirname(createRequire(join(dist, "runner.mjs")).resolve("open-computer-use/package.json"))
  if (process.platform === "darwin") {
    assert.ok(statSync(join(ocu, "dist/Open Computer Use.app/Contents/MacOS/OpenComputerUse")).isFile())
  }

  const workspace = mkdtempSync(join(tmpdir(), "moyai-runner-"))
  const runner = spawn(process.execPath, [join(dist, "runner.mjs")], {
    env: { ...env, HOST: "127.0.0.1", PORT: String(await freePort()), MOYAI_RUNNER_LOCAL: "true", MOYAI_WORKSPACE_DIR: workspace },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let errors = ""
  runner.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk })
  for await (const line of createInterface({ input: runner.stdout })) if (line.includes("listening")) break
  runner.kill()
  await once(runner, "close")
  rmSync(workspace, { recursive: true, force: true })
  assert.doesNotMatch(errors, /moyai-oidc token/)
})
