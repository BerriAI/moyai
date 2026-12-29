import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs"
import module from "node:module"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "./build.mjs"
import { startGateway } from "./gateway.mjs"
import { LocalSandboxes } from "./sandboxes.mjs"
import { loadSettings, sessionSecret } from "./settings.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const home = process.env.MOYAI_HOME || join(homedir(), ".moyai")
mkdirSync(home, { recursive: true })
const args = process.argv.slice(2)
const settings = await loadSettings(home, args.includes("--setup"))
// The environment wins over the saved gateway, so one run can point elsewhere.
const saved = !process.env.LITELLM_API_BASE && settings.gateway
// With single sign-on the server signs you in at the gateway and uses your own access, so no key is involved.
const sso = Boolean(saved) && saved.signIn === "sso"
if (saved && !sso) {
  // The saved address is the gateway itself; its model API lives under /v1.
  process.env.LITELLM_API_BASE = `${saved.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`
  process.env.LITELLM_API_KEY = saved.apiKey ?? ""
}
const gateway = sso ? { close() {} } : await startGateway(process.env)
if (!gateway) {
  console.error("Set ANTHROPIC_API_KEY or OPENAI_API_KEY, or run npm run moyai -- --setup to use an AI gateway you already have.")
  process.exit(1)
}
// With the built-in relay, provider keys stay here and never reach a sandbox.
if (!sso && !process.env.LITELLM_API_BASE) {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"]) delete process.env[name]
}

const cli = settings.interface === "cli"
const entries = await build(root, cli)
// Later launches reuse compiled server code and skip most of the parse time.
module.enableCompileCache?.(join(home, "compile-cache"))
process.env.NODE_COMPILE_CACHE = join(home, "compile-cache")

// Harnesses come from this checkout's dependencies, then anything already installed.
// The catalog still starts the Claude Code adapter under its earlier name.
const bin = join(home, "bin")
mkdirSync(bin, { recursive: true })
rmSync(join(bin, "claude-code-acp"), { force: true })
symlinkSync(join(root, "node_modules/.bin/claude-agent-acp"), join(bin, "claude-code-acp"))
process.env.PATH = [bin, join(root, "node_modules/.bin"), process.env.PATH].join(delimiter)

// Settings for a cluster deployment do not apply to one person's machine. Left in
// place, they send checkpoints over HTTP or make the server refuse to start.
for (const name of ["OPENSANDBOX_DOMAIN", "MOYAI_SANDBOX_ENDPOINTS", "GITHUB_ORGANIZATION", "MOYAI_GATEWAY_LOGIN_REGISTRATION"]) delete process.env[name]
const port = Number(process.env.PORT || 8787)
const origin = `http://127.0.0.1:${port}`
Object.assign(process.env, {
  HOST: "127.0.0.1",
  PORT: String(port),
  MOYAI_PUBLIC_URL: origin,
  MOYAI_INTERNAL_URL: origin,
  MOYAI_AUTH_MODE: "dev",
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_HTTP_DRAIN_SECONDS: "1",
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_LOCAL_CHECKPOINT_DIR: join(home, "checkpoints"),
  ...(sso
    ? { MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: saved.baseUrl.replace(/\/v1\/?$/, ""), MOYAI_SESSION_SECRET: sessionSecret(home) }
    : { LITELLM_API_BASE: gateway.base, LITELLM_API_KEY: gateway.key }),
})

const sandboxes = new LocalSandboxes(entries.runner, home, cli)
const { createServer } = await import(pathToFileURL(entries.server).href)
const server = await createServer({ sandboxes })
// Sign-in is off, so only this machine's own pages may call the app: reject
// other sites' requests and names that rebind to loopback.
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
server.app.addHook("onRequest", async (request, reply) => {
  const { host, origin: from } = request.headers
  if (!hosts.has(host) || (from && !hosts.has(from.replace(/^http:\/\//, "")))) return reply.status(403).send({ error: "Forbidden" })
  // The gateway returns a sign-in to 127.0.0.1, so the sign-in has to start there too.
  if (sso && request.method === "GET" && host !== `127.0.0.1:${port}`) return reply.redirect(origin + request.url)
})
const { DEFAULT_HARNESSES } = await import(pathToFileURL(join(root, "packages/shared/dist/index.js")).href)
const installed = command => process.env.PATH.split(delimiter).some(dir => existsSync(join(dir, command)))
await server.store.putSetting("disabled_harnesses", {
  disabledHarnessIds: DEFAULT_HARNESSES.filter(harness => !installed(harness.command)).map(harness => harness.id),
})
server.orchestrator.startIdleReaper()
await server.scheduler.syncAll()
await server.app.listen({ port, host: "127.0.0.1" })

// Runners must never outlive this process, whichever way it ends.
process.on("exit", () => {
  sandboxes.kill()
  terminal?.kill()
})
let stopping = false
let terminal
async function stop(code) {
  if (stopping) process.exit(1)
  stopping = true
  terminal?.kill()
  await server.close().catch(() => {})
  gateway.close()
  process.exit(code)
}
for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => stop(0))

if (cli) {
  // The terminal app owns the keyboard, including Ctrl+C. Moyai stops when it exits.
  process.on("SIGINT", () => {})
  const forwarded = args.filter(arg => arg !== "--setup")
  // Help, the version, and signing in or out need no sign-in first.
  const offline = forwarded.some(arg => ["--help", "-h", "--version", "-v"].includes(arg)) || ["login", "logout"].includes(forwarded[0])
  const run = (argv, stdio) => spawn(process.execPath, [entries.cli, ...argv], {
    stdio, env: { ...process.env, MOYAI_URL: origin, MOYAI_CONFIG_DIR: join(home, "cli") },
  })
  // A sign-in lasts for one launch and a piped command cannot open the browser, so sign in before it runs.
  if (sso && !offline && !(process.stdin.isTTY && process.stdout.isTTY)) {
    terminal = run(["login"], ["ignore", 2, 2])
    const [code] = await once(terminal, "exit")
    if (code !== 0 && !stopping) await stop(code ?? 1)
  }
  if (!stopping) {
    terminal = run(forwarded, "inherit")
    // When Moyai is already stopping it ended the terminal app itself, so let that stop finish.
    terminal.once("exit", code => { if (!stopping) void stop(code ?? 1) })
  }
} else {
  process.on("SIGINT", () => stop(0))
  console.log(`Open ${origin}`)
}
