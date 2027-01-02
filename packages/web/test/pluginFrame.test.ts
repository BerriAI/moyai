import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import {
  connectPluginFrame, grantedPermissions, isPluginReady, pluginContentPolicy, pluginData, pluginFrameSandbox, pluginFrameSdk, pluginFrameUrl,
  type PluginData, type PluginSession,
} from "../src/pluginFrame"

const { JSDOM } = createRequire(import.meta.url)("jsdom")

// A session as the app holds it, with fields no plugin may ever see.
const session = {
  id: "s1", title: "Fix the login page", status: "running", harnessId: "claude-code", modelId: "anthropic/claude",
  pullRequests: [{ repository: "acme/web", prNumber: 7, branch: "fix/login", status: "open" }],
  userId: "u1", sandboxEndpoint: "https://sandbox.internal", nativeSessionId: "native", token: "secret",
} as unknown as PluginSession

test("a plugin frame runs scripts and shares nothing else with Moyai", () => {
  assert.equal(pluginFrameSandbox, "allow-scripts")
})

test("a permission is granted only when the manifest asked for it and an admin approved it", () => {
  assert.deepEqual(grantedPermissions(["session.read.meta", "viewer.read"], ["session.read.meta"]), ["session.read.meta"])
  assert.deepEqual(grantedPermissions(["session.read.meta"], []), [], "asking is not enough")
  assert.deepEqual(grantedPermissions([], ["session.read.meta"]), [], "an approval the manifest never asked for grants nothing")
  assert.deepEqual(grantedPermissions(["session.token", "session"], ["session.token", "session"]), [], "an unknown permission is never granted")
})

test("a plugin gets the granted data and nothing else from the session", () => {
  assert.deepEqual(pluginData([], session), {}, "a plugin with no permissions receives no session data")
  const meta = pluginData(["session.read.meta"], session)
  assert.deepEqual(meta, { session: { id: "s1", title: "Fix the login page", status: "running", harness: "claude-code", model: "anthropic/claude" } })
  assert.doesNotMatch(JSON.stringify(meta), /secret|sandbox\.internal|native|u1|acme/)
})

test("the plugin origin's policy sandboxes the page, lets only the app frame it and allows no network", () => {
  const policy = pluginContentPolicy("https://moyai.example")
  assert.match(policy, /^sandbox allow-scripts; default-src 'none';/, "a page opened in a tab is sandboxed too")
  assert.match(policy, /script-src 'self'; style-src 'self';/)
  assert.match(policy, /connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors https:\/\/moyai\.example$/)
  assert.doesNotMatch(policy, /\*|unsafe|allow-same-origin|allow-forms|allow-popups|allow-top-navigation/)
})

test("a plugin page is framed only from an origin of its own", () => {
  const app = "https://moyai.example"
  assert.equal(pluginFrameUrl("https://notes.plugins.example/panel.html", app), "https://notes.plugins.example/panel.html")
  assert.equal(pluginFrameUrl("http://127.0.0.1:9000/panel.html", app), "http://127.0.0.1:9000/panel.html", "a local plugin host")
  for (const entry of ["https://moyai.example/plugins/notes/panel.html", "/plugins/notes/panel.html", "http://notes.plugins.example/panel.html",
    "https://moyai.example@evil.example/panel.html", "javascript:alert(1)", "data:text/html,<p>hi</p>", "about:srcdoc", ""]) {
    assert.equal(pluginFrameUrl(entry, app), undefined, entry)
  }
})

test("the SDK in the frame answers only the app that framed it", () => {
  const sdk = pluginFrameSdk("https://moyai.example")
  assert.match(sdk, /const app = "https:\/\/moyai\.example", parent = window\.parent, post = parent\.postMessage\.bind\(parent\)/)
  assert.match(sdk, /if \(event\.source !== parent \|\| event\.origin !== app\) return/)
  assert.match(sdk, /post\(\{ moyai: "plugin\.ready", v: 1 \}, app\)/, "the frame's only message names the app as its target")
  assert.doesNotThrow(() => new Function(sdk), "it is a script the plugin origin can serve as is")
})

// Runs the SDK as the plugin origin would serve it, in a stand-in frame window.
function sdkFrame(app = "https://moyai.example") {
  const parent = { postMessage: (message: unknown, target: string) => { posted.push([message, target]) } }
  const posted: unknown[] = []
  let onMessage = (_event: unknown) => {}
  const frame = { parent, addEventListener: (_type: string, listener: typeof onMessage) => { onMessage = listener } } as Record<string, any>
  new Function("window", pluginFrameSdk(app))(frame)
  const seen: unknown[] = []
  frame.moyai.onData((data: unknown) => seen.push(data))
  const connect = (over: Record<string, unknown> = {}) => {
    const channel = new MessageChannel()
    onMessage({ source: parent, origin: app, data: { moyai: "plugin.connect", v: 1 }, ports: [channel.port2], ...over })
    return channel
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  return { parent, posted, seen, connect, settle, frame }
}

test("the SDK takes a channel only from the app that framed it, and only the exact connect message", async () => {
  const { posted, seen, connect, settle } = sdkFrame()
  assert.deepEqual(posted, [[{ moyai: "plugin.ready", v: 1 }, "https://moyai.example"]])
  const refused = [
    connect({ source: {} }), connect({ origin: "https://evil.example" }), connect({ origin: "null" }),
    connect({ data: { moyai: "plugin.connect", v: 2 } }), connect({ data: { moyai: "plugin.connect", v: 1, extra: true } }),
    connect({ data: "plugin.connect" }), connect({ ports: [] }),
  ]
  for (const channel of refused) channel.port1.postMessage({ type: "data", data: one })
  await settle()
  assert.deepEqual(seen, [], "a channel from anyone else, or with a message outside the contract, is never used")
  for (const channel of refused) { channel.port1.close(); channel.port2.close() }
})

test("the SDK hands the plugin only well-formed data messages", async () => {
  const { seen, connect, settle, frame } = sdkFrame()
  const channel = connect()
  for (const message of [null, "data", { type: "data" }, { type: "data", data: null }, { type: "data", data: "x" },
    { type: "other", data: one }, { type: "data", data: one, extra: true }]) channel.port1.postMessage(message)
  await settle()
  assert.deepEqual(seen, [])
  channel.port1.postMessage({ type: "data", data: one })
  await settle()
  assert.deepEqual(seen, [one])
  const late: unknown[] = []
  frame.moyai.onData((data: unknown) => late.push(data))
  assert.deepEqual(late, [one], "a listener added later gets the data already here")
  assert.ok(Object.isFrozen(frame.moyai))
  channel.port1.close()
  channel.port2.close()
})

test("only a versioned ready message opens a channel", () => {
  assert.ok(isPluginReady({ moyai: "plugin.ready", v: 1 }))
  for (const value of [null, "plugin.ready", {}, { moyai: "plugin.ready" }, { moyai: "plugin.ready", v: 2 }, { moyai: "plugin.connect", v: 1 },
    { moyai: "plugin.ready", v: 1, want: "session.token" }]) {
    assert.equal(isPluginReady(value), false)
  }
})

function host() {
  const window = new JSDOM("<body><iframe></iframe><iframe></iframe></body>").window
  const [frame, other] = [...window.document.querySelectorAll("iframe")].map((item: any) => item.contentWindow)
  const sent: { message: unknown; target: string; ports: MessagePort[] }[] = []
  frame.postMessage = (message: unknown, target: string, ports: MessagePort[]) => { sent.push({ message, target, ports }) }
  const say = (data: unknown, source: unknown, origin: string) =>
    window.dispatchEvent(new window.MessageEvent("message", { data, source, origin }))
  return { window, frame, other, sent, say }
}

const received = (port: MessagePort) => new Promise<unknown>(resolve => { port.onmessage = event => resolve(event.data) })
const ready = { moyai: "plugin.ready", v: 1 }
const one: PluginData = { session: { id: "s1", title: "One", status: "idle", harness: "h", model: "m" } }
const two: PluginData = { session: { ...one.session!, title: "Two", status: "running" } }

test("the app connects only to its own sandboxed frame", async () => {
  const { window, frame, other, sent, say } = host()
  const connection = connectPluginFrame(() => frame, one, window)
  say(ready, other, "null")
  say(ready, window, "null")
  say(ready, frame, "https://moyai.example")
  say(ready, frame, "https://evil.example")
  say({ moyai: "plugin.data" }, frame, "null")
  assert.equal(sent.length, 0, "another window, a frame with a real origin and an unknown message get nothing")

  say(ready, frame, "null")
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].message, { moyai: "plugin.connect", v: 1 }, "the window message carries no data")
  assert.equal(sent[0].ports.length, 1)
  assert.deepEqual(await received(sent[0].ports[0]), { type: "data", data: one })

  // Whatever the frame writes to its port is read and dropped; the app's side keeps working.
  for (let i = 0; i < 50; i++) sent[0].ports[0].postMessage({ moyai: "plugin.token", flood: "x".repeat(1000) })
  connection.send(two)
  assert.deepEqual(await received(sent[0].ports[0]), { type: "data", data: two })
  assert.equal(sent.length, 1, "later data travels on the channel, never on the window")

  connection.close()
  say(ready, frame, "null")
  assert.equal(sent.length, 1, "a closed connection answers nobody")
  sent[0].ports[0].close()
  window.close()
})

test("only the first document in the frame gets a channel, with the latest data", async () => {
  const { window, frame, sent, say } = host()
  const connection = connectPluginFrame(() => frame, {}, window)
  connection.send(two)
  assert.equal(sent.length, 0, "nothing is sent before the frame asks")
  // Some browsers fire load for the frame's first blank page. It must not count against the plugin's page.
  connection.loaded()
  connection.loaded()
  say(ready, frame, "null")
  connection.loaded()
  assert.deepEqual(await received(sent[0].ports[0]), { type: "data", data: two })
  // A page the frame opened later keeps the sandbox's opaque origin and the same window, and still gets nothing.
  say(ready, frame, "null")
  assert.equal(sent.length, 1)

  // A second load means the frame left the document Moyai wrote, so its channel closes.
  connection.loaded()
  const late: unknown[] = []
  sent[0].ports[0].onmessage = event => late.push(event.data)
  connection.send(one)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(late, [])
  sent[0].ports[0].close()
  window.close()
})
