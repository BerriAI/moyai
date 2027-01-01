import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import module from "node:module"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { startGateway } from "./gateway.mjs"
import { LocalSandboxes } from "./sandboxes.mjs"
import { loadSettings, sessionSecret } from "./settings.mjs"
import { setupComputer } from "./computer-setup.mjs"
import { detectLocalHarnesses, LOCAL_HARNESSES } from "./harnesses.mjs"
import { checkLater, installedByScript, newestUpgrade, prune, relaunch, upgrade } from "./upgrade.mjs"

const here = dirname(fileURLToPath(import.meta.url))
// Installed from npm, the server, runner, web app and terminal app are prebuilt beside this file. A checkout builds them on first run.
const packaged = existsSync(join(here, "server.mjs"))
const root = resolve(here, packaged ? ".." : "../..")
// An installed package is on PATH as `moyai`. Through npx it is not, so name the command that works again.
const command = !packaged ? "npm run moyai --" : process.env.npm_command === "exec" ? "npx @berriai/moyai" : "moyai"
// Moyai's version is its release: the package's version from npm, or in a checkout the release tag it is at or past,
// such as 2026.1229.310-4-gabc1234. A checkout without tags is just "dev".
const release = packaged
  ? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version
  : spawnSync("git", ["describe", "--tags", "--match", "v[0-9]*"], { cwd: root, encoding: "utf8" }).stdout?.trim().replace(/^v/, "") || "dev"
const args = process.argv.slice(2)
const home = process.env.MOYAI_HOME || join(homedir(), ".moyai")
// A release installed with the install script keeps itself current: see upgrade.mjs.
// It hands over to the newest release an upgrade added beside it.
const autoUpgrade = process.env.MOYAI_AUTO_UPGRADE !== "false"
const base = packaged && installedByScript(here)
// Set by the installed release for the one it handed over to. Nothing this one starts should inherit it.
const upgraded = packaged && process.env.MOYAI_UPGRADED === "1"
delete process.env.MOYAI_UPGRADED
if (base && !upgraded && autoUpgrade) {
  // Staying current is a convenience. Whatever goes wrong with it, Moyai still opens.
  try { prune(home, release) } catch {}
  let next
  try { next = newestUpgrade(home, release) } catch {}
  if (next) await relaunch(next.launcher, args)
}
if (args[0] === "--version" || args[0] === "-v") {
  console.log(release)
  process.exit(0)
}
if (args.includes("--computer-setup")) process.exit(setupComputer())
mkdirSync(home, { recursive: true })
// It holds keys, session files and commands Moyai runs, so on a shared computer nobody else may read or change it.
chmodSync(home, 0o700)
if (args.includes("--upgrade")) process.exit(upgrade({ home, release, here, managed: base || upgraded, auto: autoUpgrade }))
if ((base || upgraded) && autoUpgrade && process.stdin.isTTY && process.stdout.isTTY) {
  try { checkLater({ home, launcher: fileURLToPath(import.meta.url), upgraded }) } catch {}
}
const settings = await loadSettings(home, args.includes("--setup"), command)
const connections = settings.harnesses
if (connections && (!Object.keys(connections).length || Object.entries(connections).some(([id, value]) =>
  !LOCAL_HARNESSES.some(agent => agent.id === id) || !["existing", "gateway"].includes(value?.source)))) {
  throw new Error(`Choose at least one supported agent with ${command} --setup.`)
}
const existingHarnesses = connections ? Object.entries(connections).filter(([, value]) => value.source === "existing").map(([id]) => id) : []
const gatewayNeeded = !connections || Object.values(connections).some(value => value.source === "gateway")
const nativeCommands = detectLocalHarnesses(process.env, home)
for (const id of existingHarnesses) {
  if (!nativeCommands[id]) {
    const agent = LOCAL_HARNESSES.find(agent => agent.id === id)
    throw new Error(`${agent.name} is no longer on PATH (${agent.command}). Install it again, or run ${command} --setup to change its connection.`)
  }
}
// Preserve the user's provider environment only for agents explicitly using their existing setup.
const localHarnessEnv = Object.fromEntries(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"]
  .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]))
// codex-acp otherwise chooses its bundled Codex, even when a native command is on PATH.
if (existingHarnesses.includes("codex") && !process.env.CODEX_PATH) localHarnessEnv.CODEX_PATH = nativeCommands.codex
// The environment wins over the saved gateway, so one run can point elsewhere.
const saved = gatewayNeeded && !process.env.LITELLM_API_BASE && settings.gateway
// With single sign-on the server signs you in at the gateway and uses your own access, so no key is involved.
const sso = Boolean(saved) && saved.signIn === "sso"
if (saved && !sso) {
  // The saved address is the gateway itself; its model API lives under /v1.
  process.env.LITELLM_API_BASE = `${saved.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`
  process.env.LITELLM_API_KEY = saved.apiKey ?? ""
}
const gateway = sso || !gatewayNeeded ? { close() {} } : await startGateway(process.env)
if (!gateway) {
  console.error(`Run ${command} --setup to connect an existing agent, an AI gateway, or provider API keys.`)
  process.exit(1)
}
// With the built-in relay, provider keys stay here and never reach a sandbox.
if (gatewayNeeded && !sso && !process.env.LITELLM_API_BASE) {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"]) delete process.env[name]
}

// An interactive launch always keeps the terminal available, including homes
// that picked the browser in an older setup. /ui opens that same workspace.
// Preserve noninteractive browser/server launches used by scripts.
const cli = Boolean(process.stdin.isTTY && process.stdout.isTTY) || settings.interface === "cli"
const entries = packaged
  ? { server: join(here, "server.mjs"), runner: join(here, "runner.mjs"), cli: join(here, "cli.cjs") }
  : await (await import("./build.mjs")).build(root, cli)
if (packaged) process.env.MOYAI_STATIC_DIR = join(here, "web")
// Later launches reuse compiled server code and skip most of the parse time.
module.enableCompileCache?.(join(home, "compile-cache"))
process.env.NODE_COMPILE_CACHE = join(home, "compile-cache")

// The harnesses and native helper installed with Moyai are linked by name, wherever npm put them. Their folders stay off PATH,
// so a project's other commands never replace yours. Any other harness comes from your own PATH.
const bin = join(home, "bin")
mkdirSync(bin, { recursive: true })
const installedCommand = name => {
  for (let dir = here; dir !== dirname(dir); dir = dirname(dir)) {
    const path = join(dir, "node_modules/.bin", name)
    if (existsSync(path)) return path
  }
}
// The catalog still starts the Claude Code adapter under its earlier name.
for (const [name, source] of Object.entries({ "claude-code-acp": "claude-agent-acp", "codex-acp": "codex-acp", codex: "codex", ocu: "ocu" })) {
  rmSync(join(bin, name), { force: true })
  const path = installedCommand(source)
  if (path) symlinkSync(path, join(bin, name))
}
process.env.PATH = [bin, process.env.PATH].join(delimiter)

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
  MOYAI_LOCAL_WORKSPACE: "true",
  MOYAI_LOCAL_HARNESS_AUTH_IDS: existingHarnesses.join(","),
  MOYAI_LOCAL_GATEWAY_ENABLED: String(gatewayNeeded),
  MOYAI_SESSION_SECRET: process.env.MOYAI_SESSION_SECRET || sessionSecret(home),
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_HTTP_DRAIN_SECONDS: "1",
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_LOCAL_CHECKPOINT_DIR: join(home, "checkpoints"),
  // macOS uses the actual user's apps. The helper starts only when a computer tool is called.
  MOYAI_COMPUTER_ENABLED: process.env.MOYAI_COMPUTER_ENABLED ?? String(process.platform === "darwin"),
  ...(sso
    ? { MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: saved.baseUrl.replace(/\/v1\/?$/, "") }
    : { LITELLM_API_BASE: gateway.base ?? origin + "/v1", LITELLM_API_KEY: gateway.key ?? "" }),
})

// A runner only starts when it is run by its real path.
const sandboxes = new LocalSandboxes(realpathSync(entries.runner), home, cli)
const { createServer } = await import(pathToFileURL(entries.server).href)
const server = await createServer({ sandboxes, localDataDir: join(home, "state"), localHarnessEnv })
// Sign-in is off, so only this machine's own pages may call the app: reject
// other sites' requests and names that rebind to loopback.
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
server.app.addHook("onRequest", async (request, reply) => {
  const { host, origin: from } = request.headers
  if (!hosts.has(host) || (from && !hosts.has(from.replace(/^http:\/\//, "")))) return reply.status(403).send({ error: "Forbidden" })
  // The gateway returns a sign-in to 127.0.0.1, so the sign-in has to start there too.
  if (sso && request.method === "GET" && host !== `127.0.0.1:${port}`) return reply.redirect(origin + request.url)
})
const { DEFAULT_HARNESSES } = await import("../../packages/shared/dist/index.js")
const installed = command => process.env.PATH.split(delimiter).some(dir => existsSync(join(dir, command)))
await server.store.putSetting("disabled_harnesses", {
  disabledHarnessIds: DEFAULT_HARNESSES.filter(harness => !installed(harness.command) || (connections && !connections[harness.id])).map(harness => harness.id),
})
const setupFingerprint = connections && JSON.stringify({ harnesses: connections, defaultHarness: settings.defaultHarness })
const previousSetup = await server.store.getSetting("local_harness_setup")
if (setupFingerprint && previousSetup?.value.fingerprint !== setupFingerprint && settings.defaultHarness && connections[settings.defaultHarness]) {
  const current = await server.store.getSetting("session_defaults")
  const native = existingHarnesses.includes(settings.defaultHarness)
  await server.store.putSetting("session_defaults", {
    ...current?.value, harnessId: settings.defaultHarness,
    modelId: native ? "native-default" : current?.value.modelId === "native-default" ? null : current?.value.modelId ?? null,
  })
  await server.store.putSetting("local_harness_setup", { fingerprint: setupFingerprint })
}
server.orchestrator.startIdleReaper()
// A checkout keeps the server bundle it built until the next build, and one from before the plugin host has no plugins.
await (server.plugins ? server.plugins.start() : server.scheduler.syncAll())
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
  // A gateway sign-in lasts for one launch, so the terminal app may sign in even when its output is piped.
  terminal = spawn(process.execPath, [entries.cli, ...args.filter(arg => arg !== "--setup")], {
    stdio: "inherit", env: { ...process.env, MOYAI_URL: origin, MOYAI_CONFIG_DIR: join(home, "cli"), MOYAI_VERSION: release, ...(sso && { MOYAI_SIGN_IN_PIPED: "true" }) },
  })
  // When Moyai is already stopping it ended the terminal app itself, so let that stop finish.
  terminal.once("exit", code => { if (!stopping) void stop(code ?? 1) })
} else {
  process.on("SIGINT", () => stop(0))
  console.log(`Open ${origin}`)
}
