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
async function provider(t) {
  const keys = new Set()
  const paths = new Set()
  const server = createServer(async (req, res) => {
    keys.add(req.headers["x-api-key"])
    paths.add(req.url.split("?")[0])
    for await (const _ of req) { /* drain */ }
    if (req.method === "GET") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-test" }] }))
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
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
  return { url: `http://127.0.0.1:${server.address().port}`, keys, paths }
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
  const model = await provider(t)
  const home = mkdtempSync(join(tmpdir(), "moyai-local-"))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  writeFileSync(join(home, "settings.json"), JSON.stringify({ interface: "cli", gateway: { baseUrl: model.url, apiKey: "gateway-key" } }))
  chmodSync(join(home, "settings.json"), 0o644)
  const child = spawn(process.execPath, [launcher, "-p", "ping", "--harness", "claude-code", "--model", "claude-test"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOYAI_HOME: home, PORT: String(await freePort()) },
    stdio: ["ignore", "pipe", "inherit"],
  })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
  const [code] = await once(child, "exit")
  assert.equal(code, 0, output)
  assert.match(output, /pong/)
  // The saved address is the gateway itself, so the launcher adds the API prefix.
  assert.deepEqual([...model.paths].sort(), ["/model/info", "/v1/messages"])
  assert.equal(statSync(home).mode & 0o777, 0o700)
  // The settings hold the gateway key, so the launcher makes them private again.
  assert.equal(statSync(join(home, "settings.json")).mode & 0o777, 0o600)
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
  const start = await fetch(`${origin}/api/auth/litellm/start`, { method: "POST" })
  assert.equal(start.status, 200, await start.clone().text())
  const authorize = new URL((await start.json()).url)
  assert.equal(authorize.origin + authorize.pathname, `http://127.0.0.1:${gateway.address().port}/authorize`)
  assert.equal(authorize.searchParams.get("client_id"), "local-moyai")
  assert.equal(authorize.searchParams.get("redirect_uri"), `${origin}/auth/litellm/callback`)
  assert.equal(readFileSync(join(home, "settings.json"), "utf8").includes("apiKey"), false)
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

test("npm run moyai explains which key to set", () => {
  const result = spawnSync(process.execPath, [launcher], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: "utf8" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /ANTHROPIC_API_KEY or OPENAI_API_KEY/)
})

test("the npm package holds everything the server and runner load", { skip: !process.env.MOYAI_LAUNCHER }, async () => {
  const dist = dirname(realpathSync(launcher))
  const env = { PATH: process.env.PATH, HOME: process.env.HOME }
  const helper = spawnSync(process.execPath, [join(dist, "oidc-cli.js")], { env, encoding: "utf8", timeout: 30_000 })
  assert.equal(helper.status, 1)
  assert.match(helper.stderr, /moyai-oidc token/)
  // Loaded only when a 1Password connection is used, so nothing else would notice it missing.
  assert.ok(createRequire(join(dist, "server.mjs")).resolve("@1password/sdk"))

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
