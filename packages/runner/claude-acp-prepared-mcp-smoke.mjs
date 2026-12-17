import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { createInterface } from "node:readline"
import { once } from "node:events"

const adapter = process.argv[2]
assert.ok(adapter, "Usage: node claude-acp-prepared-mcp-smoke.mjs <patched-adapter-directory>")
const sdkPackage = [
  join(adapter, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"),
  join(dirname(dirname(adapter)), "@anthropic-ai/claude-agent-sdk/package.json"),
]
const cwd = await mkdtemp(join(tmpdir(), "commit-real-acp-"))
const calls = []
const upstream = createServer(async (req, res) => {
  if (req.method === "GET") { res.writeHead(405).end(); return }
  if (req.method === "DELETE") { res.writeHead(204).end(); return }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks))
  calls.push(body.method)
  if (req.url.endsWith("/commit")) delegationCalls.push(body.method)
  if (req.url.endsWith("/broken")) { res.writeHead(403).end(); return }
  if (body.method.startsWith("notifications/")) { res.writeHead(202).end(); return }
  const result = body.method === "initialize"
    ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "slack-files", version: "1" } }
    : { tools: [{ name: req.url.endsWith("/commit") ? "open_pull_request" : "slack_reply", inputSchema: { type: "object" } }] }
  res.writeHead(200, { "content-type":"application/json" }).end(JSON.stringify({jsonrpc:"2.0", id: body.id, result}))
})
await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve))
const port = upstream.address().port
const delegationCalls = []
const child = spawn(process.execPath, [join(adapter,"dist/index.js")], {
  cwd, env: { PATH:process.env.PATH, HOME:cwd, ANTHROPIC_BASE_URL:"http://127.0.0.1:9",
    ANTHROPIC_API_KEY:"<API_KEY>", ANTHROPIC_MODEL:"claude-sonnet-4-6", CLAUDE_CODE_MCP_STARTUP_WAIT_MS:"0" },
})
const pending = new Map()
let counter = 0
child.stderr.on("data", chunk => process.stderr.write(chunk))
createInterface({input:child.stdout}).on("line", line => {
  const message = JSON.parse(line)
  if (message.id && !message.method) pending.get(message.id)?.(message)
})
function request(method, params) {
  const id = ++counter
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(method + " timed out")), 12000)
    pending.set(id, message => { clearTimeout(timeout); pending.delete(id); resolve(message) })
    child.stdin.write(JSON.stringify({jsonrpc:"2.0", id, method, params})+"\n")
  })
}
const children = () => readFile("/proc/"+child.pid+"/task/"+child.pid+"/children","utf8").then(value => value.trim())
try {
  const init = await request("initialize",{protocolVersion:1,clientCapabilities:{}})
  assert.equal(init.result?._meta?.commitPreparedMcp, true, JSON.stringify(init))
  const created = await request("session/new",{cwd,mcpServers:[]})
  assert.ok(created.result?.sessionId, JSON.stringify(created))
  const { sessionId } = created.result
  const original = await children()
  assert.ok(original, "native Claude process must be running")
  const server = name => ({name,type:"http",url:"http://127.0.0.1:"+port+"/"+"a".repeat(43)+"/mcp/"+name,headers:[]})
  const attached = await request("_commit/attach_prepared_mcp",{sessionId,mcpServers:[server("slack-files")],exact:true})
  assert.deepEqual(attached.result, {attached:true,servers:["slack-files"]}, JSON.stringify(attached))
  assert.equal(await children(), original)
  assert.ok(calls.includes("tools/list"),JSON.stringify(calls))
  const finalized = await request("_commit/attach_prepared_mcp",{
    sessionId, mcpServers:[server("slack-files"),server("commit")], exact:true,
  })
  assert.deepEqual(finalized.result, {attached:true,servers:["slack-files","commit"]}, JSON.stringify(finalized))
  assert.equal(await children(), original)
  assert.ok(delegationCalls.includes("tools/list"), JSON.stringify(delegationCalls))
  console.log(JSON.stringify({adapter:JSON.parse(await readFile(join(adapter,"package.json"))).version,
    sdk:JSON.parse(await Promise.any(sdkPackage.map(path => readFile(path)))).version,
    sameNativeProcess:true, calls}))
  const another = await request("session/new",{cwd,mcpServers:[]})
  assert.ok(another.result?.sessionId, JSON.stringify(another))
  const rejected = await request("_commit/attach_prepared_mcp",{
    sessionId:another.result.sessionId,mcpServers:[server("slack-files"),server("broken")],
  })
  assert.equal(rejected.error?.code, -32603, JSON.stringify(rejected))
  const retry = await request("_commit/attach_prepared_mcp",{sessionId:another.result.sessionId,mcpServers:[server("slack-files")]})
  assert.deepEqual(retry.result,{attached:false},JSON.stringify(retry))
  console.log("Partial attachment fails closed and removes the native session")
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close")
    child.stdin.end()
    child.kill()
    await closed
  }
  upstream.closeAllConnections()
  upstream.close()
  await rm(cwd,{recursive:true,force:true,maxRetries:3})
}
