import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { RunnerTurnRequest } from "@moyai/shared"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import Fastify from "fastify"
import { computerToolName } from "./computer/events.js"
import { chromeProfile } from "./local-chrome.js"
import { registerLocalComputer, type ComputerLock } from "./local-computer.js"

const program = `#!${process.execPath}
if (process.argv[2] === "doctor") { require("node:fs").appendFileSync(__filename + ".doctor", "opened "); return setInterval(() => {}, 1000) }
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "apps", version: "1" }, instructions: "Look first." } })
  if (method === "tools/list") send({ id, result: { tools: [
    { name: "get_app_state", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "click", inputSchema: { type: "object" }, annotations: { destructiveHint: false } },
  ] } })
  if (method === "tools/call" && params.arguments.app === "Locked") send({ id, result: { isError: true, content: [{ type: "text", text: "Accessibility permission is required. Run open-computer-use doctor." }] } })
  else if (method === "tools/call") setTimeout(() => send({ id, result: { content: [{ type: "text", text: params.name + " " + JSON.stringify(params.arguments) }] } }), params.arguments.wait || 0)
})
`

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "moyai-local-computer-"))
  const command = join(root, "apps")
  await writeFile(command, program)
  await chmod(command, 0o755)
  // The computer running the tests may have the extension.
  const home = process.env.HOME
  process.env.HOME = root
  t.after(async () => { process.env.HOME = home; await rm(root, { recursive: true, force: true, maxRetries: 5 }) })
  let owner: object | undefined
  const session = async () => {
    const app = Fastify()
    const lock: ComputerLock = {
      acquire: async () => (owner ??= lock) === lock,
      release: () => { if (owner === lock) owner = undefined },
    }
    const computer = registerLocalComputer(app, command, { project: root, output: join(root, "chrome") }, lock)
    await app.listen({ port: 0, host: "127.0.0.1" })
    t.after(() => app.close())
    const begin = async (computerKey: string | undefined = "key") => {
      const abort = new AbortController()
      const endpoint = computer.begin({ computerKey } as RunnerTurnRequest, abort.signal)
      if (!endpoint) return
      const client = new Client({ name: "harness", version: "1" })
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { authorization: `Bearer ${endpoint.token}` } } }))
      const click = async () => ((await client.callTool({ name: "click", arguments: { app: "Notes" } })).content as { text: string }[])[0].text
      const drag = (wait: number) => client.callTool({ name: "drag", arguments: { wait } })
      return { client, click, drag, stop: () => abort.abort() }
    }
    return { app, computer, begin }
  }
  return { root, session, owner: () => owner, command }
}

test("one session at a time uses the apps, until its turn ends", async t => {
  const { session, owner } = await setup(t)
  const first = await session(), second = await session()
  const a = (await first.begin())!, b = (await second.begin())!
  assert.equal(owner(), undefined, "listing tools does not take the screen")
  assert.equal(await a.click(), 'click {"app":"Notes"}')
  assert.match(await b.click(), /Another Moyai session is using the apps/)
  assert.equal(await a.click(), 'click {"app":"Notes"}')
  await first.computer.end()
  assert.equal(await b.click(), 'click {"app":"Notes"}')
  await assert.rejects(a.click())
  // A runner that shuts down gives it back too.
  await second.app.close()
  assert.equal(owner(), undefined)
})

test("keeps the screen until the last action has landed, even after Stop", async t => {
  const { session, owner } = await setup(t)
  const first = await session(), second = await session()
  const a = (await first.begin())!, b = (await second.begin())!
  void a.drag(600).catch(() => {})
  while (!owner()) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 100))
  a.stop()
  await first.computer.end()
  assert.match(await b.click(), /Another Moyai session/)
  while (owner()) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(await b.click(), 'click {"app":"Notes"}')
})

test("a new turn waits for the action a stopped turn left behind", async t => {
  const { session, owner } = await setup(t)
  const { computer, begin } = await session()
  const stopped = (await begin())!
  const started = Date.now()
  void stopped.drag(600).catch(() => {})
  while (!owner()) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 100))
  stopped.stop()
  await computer.end()
  assert.equal(await (await begin())!.click(), 'click {"app":"Notes"}')
  assert.ok(Date.now() - started >= 600)
})

test("opens the setup window when macOS permission is missing", async t => {
  const { session, command } = await setup(t)
  const { app, begin } = await session()
  const { client } = (await begin())!
  const { content } = await client.callTool({ name: "click", arguments: { app: "Locked" } })
  assert.match(JSON.stringify(content), /setup window is opening/)
  assert.doesNotMatch(JSON.stringify(content), /doctor/)
  for (let i = 0; !existsSync(command + ".doctor"); i++) { assert.ok(i < 100); await new Promise(resolve => setTimeout(resolve, 20)) }
  // Trying again does not open a second one.
  await client.callTool({ name: "click", arguments: { app: "Locked" } })
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(await readFile(command + ".doctor", "utf8"), "opened ")
  await app.close()
})

test("asks for approval where the program says none is needed", async t => {
  const { session } = await setup(t)
  const { client } = (await (await session()).begin())!
  const { tools } = await client.listTools()
  assert.deepEqual(tools.slice(0, 2).map(tool => [tool.name, tool.annotations]), [
    ["get_app_state", { readOnlyHint: true }], ["click", { destructiveHint: true, openWorldHint: true }],
  ])
  const chrome = Object.fromEntries(tools.slice(2).map(tool => [tool.name, tool.annotations]))
  assert.equal(chrome.browser_snapshot?.readOnlyHint, true)
  assert.equal(chrome.browser_click?.destructiveHint, true)
  assert.equal(chrome.browser_run_code_unsafe, undefined)
  assert.match(client.getInstructions()!, /real accounts[\s\S]*choose the tabs[\s\S]*Look first\./)
})

test("uses Chrome without taking the screen, and says what is missing", async t => {
  const { session, owner } = await setup(t)
  const { client } = (await (await session()).begin())!
  const call = async (name: string) => JSON.stringify((await client.callTool({ name, arguments: {} })).content)
  assert.match(await call("browser_snapshot"), /does not have the Playwright Extension/)
  assert.match(await call("browser_run_code_unsafe"), /not available/)
  assert.equal(owner(), undefined)
})

test("Chrome still works where the apps do not start", async t => {
  const { session, command } = await setup(t)
  await rm(command)
  const { client, click } = (await (await session()).begin())!
  assert.ok((await client.listTools()).tools.every(tool => tool.name.startsWith("browser_")))
  assert.match(await click(), /cannot be used here/)
})

test("picks the last used Chrome profile that has the extension", async t => {
  const { root } = await setup(t)
  const data = join(root, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome")
  const id = "mmlmfjhmonkocbjadbfplnigmagldckm"
  await mkdir(join(data, "Default"), { recursive: true })
  assert.equal(chromeProfile(root), undefined)
  await mkdir(join(data, "Profile 1", "Extensions", id), { recursive: true })
  await mkdir(join(data, "Profile 2"))
  await writeFile(join(data, "Profile 2", "Secure Preferences"), JSON.stringify({ extensions: { settings: { [id]: { state: 1 } } } }))
  assert.equal(chromeProfile(root), "Profile 1")
  await writeFile(join(data, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { active_time: 9 }, "Profile 1": { active_time: 1 }, "Profile 2": { active_time: 5 } } } }))
  assert.equal(chromeProfile(root), "Profile 2")
})

test("has no tools when the server does not allow it", async t => {
  const { session } = await setup(t)
  const { computer } = await session()
  assert.equal(computer.begin({} as RunnerTurnRequest, new AbortController().signal), undefined)
})

test("app tools are recognized, so what they show and type stays out of the log", () => {
  for (const title of ["mcp__computer__type_text", "computer.type_text", "computer/type_text", "Computer · type_text"]) {
    assert.equal(computerToolName(title, {}), "Computer · type_text")
  }
  for (const title of ["mcp__computer__browser_click", "computer.browser_click"]) assert.equal(computerToolName(title, {}), "Computer · browser_click")
  assert.equal(computerToolName("mcp__computer__browser", {}), "Computer · browser")
  assert.equal(computerToolName("computer science", {}), undefined)
})
