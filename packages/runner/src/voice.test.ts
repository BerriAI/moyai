import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Capture } from "./computer/capture.js"
import { Computer } from "./computer/computer.js"
import { Display } from "./computer/display.js"
import { computerMcp } from "./computer/mcp.js"
import { moyaiVoice, registerVoice, speaker, SpeechUnavailable, type Speak } from "./voice.js"

const run = promisify(execFile)
const has = (name: string) => {
  try { execFileSync("which", [name], { stdio: "ignore" }); return true } catch { return false }
}
const realDesktop = process.platform === "linux" && ["Xvfb", "ffmpeg", "ffprobe"].every(has)

async function streams(path: string) {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", path])
  return stdout.trim().split("\n").filter(Boolean).sort()
}

// One second of real audio stands in for the gateway's speech.
const tone = async () => (await run("ffmpeg", [
  "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-f", "mp3", "-",
], { encoding: "buffer", maxBuffer: 1024 * 1024 })).stdout

it("puts narration on the audio track of a recording, and leaves an un-narrated one silent", {
  skip: !realDesktop, timeout: 60_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "moyai-narration-"))
  const screen = ":" + (200 + process.pid % 700)
  const xvfb = spawn("Xvfb", [screen, "-screen", "0", "1280x800x24", "-nolisten", "tcp"], { stdio: "ignore" })
  t.after(async () => {
    xvfb.kill("SIGKILL")
    await rm(dir, { recursive: true, force: true })
  })
  for (let tries = 0; tries < 50 && !await run("xdpyinfo", ["-display", screen]).then(() => true, () => false); tries++) await sleep(100)
  const display = { dir, env: { DISPLAY: screen, PATH: process.env.PATH!, HOME: dir } } as unknown as Display
  const capture = new Capture(display, () => {})

  await capture.start("agent")
  await sleep(1000)
  const [silent] = await capture.stop(true)
  assert.deepEqual(await streams(silent), ["video"], "a recording nobody narrated has no audio stream")
  assert.equal(capture.narrated, false)

  await capture.start("agent")
  const audio = await tone()
  const first = await capture.narrate(async () => audio)
  const second = await capture.narrate(async () => audio)
  assert.ok(Math.abs(first.seconds - 1) < 0.2, "reports how long the line takes to say")
  assert.ok(second.at >= first.at + first.seconds, "a line waits for the one before it")
  const [narrated] = await capture.stop(true)
  assert.deepEqual(await streams(narrated), ["audio", "video"])
  assert.equal(capture.narrated, true)
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", narrated])
  assert.ok(Number(stdout) >= second.at + second.seconds - 0.2, "stopping waits for the last line to finish")
  assert.deepEqual((await capture.files.list()).map(file => file.kind), ["recording", "recording"], "only the narrated copy is published")
})

it("defines one default voice that a deployment can change", () => {
  assert.deepEqual(Object.keys(moyaiVoice({})), ["model", "voice", "instructions"])
  assert.equal(moyaiVoice({}).model, "openai/gpt-4o-mini-tts")
  assert.equal(moyaiVoice({}).voice, "ash")
  assert.deepEqual(moyaiVoice({ MOYAI_VOICE_MODEL: "openai/tts-1", MOYAI_VOICE: "sage", MOYAI_VOICE_STYLE: "Cheerful." }),
    { model: "openai/tts-1", voice: "sage", instructions: "Cheerful." })
})

async function gateway(t: TestContext, reply: (body: Record<string, unknown>) => { status: number; type: string; body: string | Buffer }) {
  const requests: { url?: string; authorization?: string; body: Record<string, unknown> }[] = []
  const server = createServer(async (request, response) => {
    let text = ""
    for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    requests.push({ url: request.url, authorization: request.headers.authorization, body })
    const result = reply(body)
    response.writeHead(result.status, { "content-type": result.type }).end(result.body)
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === "object")
  return { url: `http://127.0.0.1:${address.port}`, requests }
}

it("speaks through the turn's gateway access in the Moyai voice", async t => {
  const { url, requests } = await gateway(t, body => body.input === "down"
    ? { status: 403, type: "application/json", body: '{"error":"Model unavailable for this user."}' }
    : { status: 200, type: "audio/mpeg", body: Buffer.from("speech") })
  const turn = { gatewayBaseUrl: url + "/api/internal/gateway/v1", gatewayScriptToken: "script-token" }
  const signal = new AbortController().signal

  assert.equal(speaker({ ...turn, gatewayScriptToken: undefined }, url), undefined, "a turn without gateway script access has no voice")
  assert.equal(speaker({ ...turn, gatewayBaseUrl: "https://elsewhere.example.test/v1" }, url), undefined, "the credential only goes to the deployment's relay")

  const speak = speaker(turn, url)!
  assert.equal((await speak("Here is the fix.", signal)).toString(), "speech")
  assert.deepEqual(requests, [{
    url: "/api/internal/gateway/scripts/v1/audio/speech", authorization: "Bearer script-token",
    body: { ...moyaiVoice(), input: "Here is the fix.", response_format: "mp3" },
  }])
  await assert.rejects(speak("down", signal), (error: Error) => {
    assert.ok(error instanceof SpeechUnavailable)
    assert.match(error.message, /HTTP 403/)
    assert.match(error.message, /openai\/gpt-4o-mini-tts/)
    assert.doesNotMatch(error.message, /script-token/)
    return true
  })
})

async function captureTool(t: TestContext, speak?: Speak) {
  const computer = new Computer()
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {} }))
  const server = computerMcp(computer, new AbortController().signal, undefined, speak)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })
  t.mock.getter(Capture.prototype, "recording", () => true)
  const call = async (action: string, text?: string) => {
    const result = await client.callTool({ name: "capture", arguments: { action, text } })
    return { isError: !!result.isError, text: (result.content as { text: string }[])[0].text }
  }
  return { client, call }
}

it("tells the agent to narrate demo videos and says plainly when a video has no narration", async t => {
  const { client, call } = await captureTool(t)
  assert.match(client.getInstructions() ?? "", /narrate/)
  const tool = (await client.listTools()).tools.find(tool => tool.name === "capture")!
  assert.ok((tool.inputSchema.properties!.action as { enum: string[] }).enum.includes("narrate"))

  t.mock.method(Capture.prototype, "start", async () => {})
  t.mock.method(Capture.prototype, "stop", async () => ["/tmp/video.mp4"])
  const narrate = t.mock.method(Capture.prototype, "narrate", async () => ({ at: 0, seconds: 1 }))
  assert.match((await call("start_recording")).text, /narrate/)

  // No speech access on this turn: the recording goes on, and every result says it is silent.
  const refused = await call("narrate", "Here is the fix.")
  assert.equal(refused.isError, true)
  assert.match(refused.text, /computer\.narration_unavailable/)
  assert.match(refused.text, /no narration/)
  assert.equal(narrate.mock.callCount(), 0)
  const stopped = await call("stop_recording")
  assert.equal(stopped.isError, false)
  assert.match(stopped.text, /no narration or audio/)
  assert.match(stopped.text, /\/tmp\/video\.mp4/)
})

it("narrates in the Moyai voice and reports a speech failure without losing the video", async t => {
  let fail = false
  const spoken: string[] = []
  const { call } = await captureTool(t, async text => {
    if (fail) throw new SpeechUnavailable("The gateway refused the speech model openai/gpt-4o-mini-tts (HTTP 403).")
    spoken.push(text)
    return Buffer.from("speech")
  })
  let narrated = true
  t.mock.method(Capture.prototype, "narrate", async function (speak: () => Promise<Buffer>) {
    await speak()
    return { at: 2, seconds: 3.5 }
  })
  t.mock.method(Capture.prototype, "stop", async function (this: Capture) {
    this.narrated = narrated
    return ["/tmp/video.mp4"]
  })

  assert.match((await call("narrate")).text, /text/)
  const line = await call("narrate", "Here is the fix.")
  assert.equal(line.isError, false)
  assert.match(line.text, /2\.0s.*3\.5s/)
  assert.deepEqual(spoken, ["Here is the fix."])
  assert.match((await call("stop_recording")).text, /^Video with narration ready in Computer\./)

  fail = true
  narrated = false
  const refused = await call("narrate", "And here it is working.")
  assert.match(refused.text, /computer\.narration_unavailable\n.*HTTP 403.*no narration/s)
  assert.match((await call("stop_recording")).text, /no narration or audio/)
})

it("offers a speak tool that saves a voice note in the workspace", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-voice-"))
  const app = Fastify()
  const voice = registerVoice(app, workspace)
  await app.listen({ port: 0, host: "localhost" })
  t.after(async () => { await app.close(); await rm(workspace, { recursive: true, force: true }) })
  const turn = new AbortController()
  assert.equal(voice.begin(undefined, turn.signal), undefined, "no tool without a voice")

  let fail = false
  const endpoint = voice.begin(async text => {
    if (fail) throw new SpeechUnavailable("The gateway refused the speech model openai/gpt-4o-mini-tts (HTTP 403).")
    return Buffer.from("spoken:" + text)
  }, turn.signal)!
  const client = new Client({ name: "test-client", version: "1" })
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: { authorization: "Bearer " + endpoint.token } },
  }))
  t.after(() => client.close())
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["speak"])

  const result = await client.callTool({ name: "speak", arguments: { text: "Tests pass. PR is up." } })
  const [, path] = /Saved (\S+\.mp3)/.exec((result.content as { text: string }[])[0].text)!
  assert.ok(path.startsWith(workspace))
  assert.equal(await readFile(path, "utf8"), "spoken:Tests pass. PR is up.")

  fail = true
  const refused = await client.callTool({ name: "speak", arguments: { text: "Hello." } })
  assert.equal(refused.isError, true)
  assert.match((refused.content as { text: string }[])[0].text, /voice\.unavailable\n.*HTTP 403/s)
})
