import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, it } from "node:test"
import cookie from "@fastify/cookie"
import Fastify from "fastify"
import { pluginContentPolicy, pluginPageHeaders } from "@moyai/shared"
import { setSessionCookie } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { GOOD_ENTRY, makePluginRepo, pluginManifest, removeTempDirs } from "../runtime/moyai-plugin-repo.fixture.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import { PluginGrants } from "../runtime/plugin-grants.js"
import { PluginRegistry } from "../runtime/plugin-registry.js"
import type { CheckpointStorage } from "../runtime/storage.js"
import { registerStaticWeb } from "../static-web.js"
import { createPluginOriginServer, PLUGIN_REQUESTS_PER_MINUTE } from "./plugin-origin.js"

afterEach(removeTempDirs)

const sandboxes = { async close() {} } as unknown as SandboxProvider
const storage = {} as CheckpointStorage
const ui = "https://moyai.example.test"
const env = { MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_PUBLIC_URL: ui }
const manifest = `${pluginManifest("notes")}permissions:
  - ui.slot:session.sidePanel
  - session.read.meta
web:
  panels:
    - slot: session.sidePanel
      id: notes
      title: Review notes
      page: web/panel.html
`
const files = {
  "moyai-plugin.yaml": manifest, "index.mjs": GOOD_ENTRY, "server-only.js": "export const key = 'not for the browser'\n",
  "web/panel.html": "<script src=\"/moyai-plugin.js\"></script><script src=\"/web/panel.js\"></script>", "web/panel.js": "moyai.onData(() => {})\n",
  "web/.env": "HIDDEN=1\n", "web/moyai-plugin.js": "throw new Error('a plugin cannot replace the SDK')\n",
}

async function start(extra: Record<string, string> = {}, pluginFiles: Record<string, string> = files) {
  const store = new MemoryStore()
  const repo = makePluginRepo(pluginFiles)
  await new PluginRegistry(store, { allowSource: () => true }).install({ repoUrl: repo.url }, "admin-1")
  const server = await createServer({ config: loadConfig({ ...env, ...extra }), store, sandboxes, storage, allowPluginSource: () => true })
  const approve = (approved: string[]) => server.app.inject({ method: "PUT", url: "/api/admin/plugins/notes/permissions", payload: { approved } })
  const page = (url: string, host = "notes.plugins.example.test", headers = {}) => server.pluginOrigin!.inject({ url, headers: { host, ...headers } })
  return { server, store, approve, page, repoUrl: repo.url }
}

it("with no plugin domain, no plugin page is served anywhere and the admin is told why", async t => {
  const { server, approve } = await start()
  t.after(() => server.close())
  assert.equal((await approve(["ui.slot:session.sidePanel", "session.read.meta"])).statusCode, 200)
  assert.equal(server.pluginOrigin, undefined)
  const listed = (await server.app.inject({ url: "/api/admin/plugins" })).json()
  assert.equal(listed.panels.served, false)
  assert.deepEqual((await server.app.inject({ url: "/api/plugin-panels" })).json(), { panels: [] }, "nothing is registered without a plugin domain")
  assert.match(listed.panels.message, /MOYAI_PLUGIN_DOMAIN is not set, so no plugin panel is served or shown/)
  // The app's own server never serves a plugin file, whatever host the request names.
  for (const host of ["moyai.example.test", "notes.plugins.example.test"]) {
    for (const url of ["/web/panel.html", "/web/panel.js", "/moyai-plugin.js"]) {
      const reply = await server.app.inject({ url, headers: { host } })
      assert.ok(!reply.body.includes("moyai.onData") && !reply.body.includes("/web/panel.js"), `${host}${url}`)
    }
  }
})

it("serves an approved plugin's panel from its own origin, under the plugin policy and with no session", async t => {
  const { server, approve, page, repoUrl } = await start({ MOYAI_PLUGIN_DOMAIN: "plugins.example.test" })
  t.after(() => server.close())
  assert.equal((await server.app.inject({ url: "/api/admin/plugins" })).json().panels.served, true)

  const panels = async () => (await server.app.inject({ url: "/api/plugin-panels" })).json().panels
  assert.deepEqual(await panels(), [], "no panel is listed before an admin approves the slot")
  assert.equal((await page("/web/panel.html")).statusCode, 404, "nothing is served before an admin approves the slot")
  await approve(["session.read.meta"])
  assert.equal((await page("/web/panel.html")).statusCode, 404, "a data permission alone does not open the slot")
  await approve(["ui.slot:session.sidePanel", "session.read.meta"])

  assert.deepEqual(await panels(), [{
    plugin: "notes", id: "notes", title: "Review notes", entry: "https://notes.plugins.example.test/web/panel.html",
    requested: ["ui.slot:session.sidePanel", "session.read.meta"], approved: ["ui.slot:session.sidePanel", "session.read.meta"],
  }])
  assert.doesNotMatch(JSON.stringify(await panels()), /token|cookie|secret/i)

  const html = await page("/web/panel.html?x=1", undefined, { cookie: "moyai_session=abc; readable=1", authorization: "Bearer abc" })
  assert.equal(html.statusCode, 200, html.body)
  assert.equal(html.body, files["web/panel.html"])
  assert.equal(html.headers["content-type"], "text/html; charset=utf-8")
  assert.equal(html.headers["content-security-policy"], pluginContentPolicy(ui))
  assert.match(String(html.headers["content-security-policy"]), /^sandbox allow-scripts; .*frame-ancestors https:\/\/moyai\.example\.test$/)
  for (const [name, value] of Object.entries(pluginPageHeaders(ui))) assert.equal(html.headers[name], value, name)
  assert.equal(html.headers["access-control-allow-origin"], "*", "a sandboxed page can load its own module scripts")
  assert.equal(html.headers["access-control-allow-credentials"], undefined)
  assert.equal(html.headers["set-cookie"], undefined, "the plugin origin sets no cookie")
  assert.equal((await page("/web/panel.js")).body, files["web/panel.js"])

  const sdk = await page("/moyai-plugin.js")
  assert.match(sdk.body, /const app = "https:\/\/moyai\.example\.test"/)
  assert.ok(!sdk.body.includes("cannot replace"), "the SDK is Moyai's, not a file of the plugin's")

  // Everything else is a bare 404 that still carries the policy: other files, other plugins, other hosts, the API, writes.
  for (const url of ["/index.mjs", "/server-only.js", "/moyai-plugin.yaml", "/web/.env", "/web/", "/", "/web/../index.mjs", "/web/%2e%2e/index.mjs",
    "/web//panel.html", "/.git/config", "/api/me", "/api/admin/plugins", "/web/missing.js"]) {
    const reply = await page(url)
    assert.equal(reply.statusCode, 404, url)
    assert.equal(reply.body, "", url)
    assert.equal(reply.headers["content-security-policy"], pluginContentPolicy(ui), url)
  }
  for (const host of ["other.plugins.example.test", "plugins.example.test", "moyai.example.test", "notes.plugins.example.test.evil.example", "a.notes.plugins.example.test"]) {
    assert.equal((await page("/web/panel.html", host)).statusCode, 404, host)
  }
  for (const method of ["POST", "PUT", "DELETE"] as const) {
    assert.equal((await server.pluginOrigin!.inject({ method, url: "/web/panel.html", headers: { host: "notes.plugins.example.test" } })).statusCode, 404, method)
  }

  // Taking the approval back, or removing the plugin, stops the page at once.
  await approve([])
  assert.equal((await page("/web/panel.html")).statusCode, 404)
  assert.deepEqual(await panels(), [])
  await approve(["ui.slot:session.sidePanel"])
  assert.equal((await page("/web/panel.html")).statusCode, 200)
  assert.equal((await server.app.inject({ method: "DELETE", url: "/api/admin/plugins/notes" })).statusCode, 200)
  assert.equal((await page("/web/panel.html")).statusCode, 404)
  // The same commit installed again is a new install. This server has not loaded it, so it serves nothing for it.
  assert.equal((await server.app.inject({ method: "POST", url: "/api/admin/plugins/install", payload: { repoUrl } })).statusCode, 201)
  assert.equal((await page("/web/panel.html")).statusCode, 404)
})

it("a link is served only when the file it leads to is public too, and the server's module never is", async t => {
  // This plugin keeps its server module in the panel's folder.
  const inFolder = { ...files, "moyai-plugin.yaml": manifest.replace("entry: index.mjs", "entry: web/server.mjs"), "web/server.mjs": GOOD_ENTRY }
  assert.notEqual(inFolder["moyai-plugin.yaml"], manifest)
  const { server, approve, page } = await start({ MOYAI_PLUGIN_DOMAIN: "plugins.example.test" }, inFolder)
  t.after(() => server.close())
  await approve(["ui.slot:session.sidePanel"])
  const web = join(server.pluginRegistry.loadedPlugin("notes")!.dir!, "web")
  const outside = join(mkdtempSync(join(tmpdir(), "moyai-outside-")), "outside.js")
  writeFileSync(outside, "export const outside = 1\n")
  symlinkSync(outside, join(web, "out.js"))
  symlinkSync("../server-only.js", join(web, "up.js"))
  symlinkSync(".env", join(web, "hidden.js"))
  symlinkSync("server.mjs", join(web, "entry.js"))
  symlinkSync("panel.js", join(web, "alias.js"))
  assert.equal((await page("/web/panel.js")).statusCode, 200)
  assert.equal((await page("/web/alias.js")).body, files["web/panel.js"], "a link to a public file is that file")
  assert.equal((await page("/web/out.js")).statusCode, 404, "a link out of the plugin folder")
  assert.equal((await page("/web/up.js")).statusCode, 404, "a link to a file outside the panel's folder")
  assert.equal((await page("/web/hidden.js")).statusCode, 404, "a link to a hidden file")
  assert.equal((await page("/web/server.mjs")).statusCode, 404, "the server's module, though it sits in the panel's folder")
  assert.equal((await page("/web/entry.js")).statusCode, 404, "a link to the server's module")
})

it("limits requests for each loaded plugin apart, and the refusal carries the policy", async t => {
  const { server, store, approve } = await start({ MOYAI_PLUGIN_DOMAIN: "plugins.example.test" })
  t.after(() => server.close())
  assert.equal(PLUGIN_REQUESTS_PER_MINUTE, 6000)
  await approve(["ui.slot:session.sidePanel"])
  // The same server the app starts, with a limit small enough to reach here.
  const origin = (await createPluginOriginServer(server.config, server.pluginRegistry, new PluginGrants(store), 3))!
  t.after(() => origin.close())
  const ask = (host: string) => origin.inject({ url: "/web/panel.js", headers: { host } })
  for (let i = 0; i < 3; i++) assert.equal((await ask("notes.plugins.example.test")).statusCode, 200)
  const refused = await ask("notes.plugins.example.test")
  assert.equal(refused.statusCode, 429)
  assert.equal(refused.headers["content-security-policy"], pluginContentPolicy(ui))
  // Host names that are no loaded plugin share one count, so made-up names cannot add counters without end.
  for (const name of ["a1", "b2", "c3"]) assert.equal((await ask(`${name}.plugins.example.test`)).statusCode, 404, name)
  assert.equal((await ask("d4.plugins.example.test")).statusCode, 429)
  assert.equal((await ask("evil.example")).statusCode, 429)
})

it("refuses a plugin domain that contains the Moyai UI or overlaps the preview domain", async () => {
  const boot = (extra: Record<string, string>) => createServer({ config: loadConfig({ ...env, ...extra }), store: new MemoryStore(), sandboxes, storage })
  await assert.rejects(boot({ MOYAI_PLUGIN_DOMAIN: "example.test" }), /must not contain the Moyai UI/)
  await assert.rejects(boot({ MOYAI_PLUGIN_DOMAIN: "moyai.example.test" }), /must not contain the Moyai UI/)
  await assert.rejects(boot({ MOYAI_PLUGIN_DOMAIN: "plugins.moyai.example.test", MOYAI_PUBLIC_URL: "http://moyai.example.test" }), /requires an HTTPS UI/)
  const signed = { MOYAI_SESSION_SECRET: "s".repeat(40) }
  await assert.rejects(boot({ ...signed, MOYAI_PLUGIN_DOMAIN: "apps.example.test", MOYAI_PREVIEW_DOMAIN: "apps.example.test" }), /overlap the preview domain/)
  await assert.rejects(boot({ ...signed, MOYAI_PLUGIN_DOMAIN: "p.apps.example.test", MOYAI_PREVIEW_DOMAIN: "apps.example.test" }), /overlap the preview domain/)
})

it("the session cookie is host-only, so a browser never sends it to the plugin domain", async () => {
  const app = Fastify()
  await app.register(cookie)
  const config = loadConfig(env)
  app.get("/in", async (_request, reply) => { setSessionCookie(reply, { id: "u", email: "u@example.test", name: "U", role: "member", teamId: null }, config); return {} })
  const set = String((await app.inject({ url: "/in" })).headers["set-cookie"])
  assert.match(set, /HttpOnly/)
  assert.match(set, /Secure/)
  assert.doesNotMatch(set, /domain=/i, "a Domain attribute would widen the cookie to other hosts")
  // No cookie the server sets anywhere may name a domain: that is what keeps every one of them off the plugin origin.
  const src = join(import.meta.dirname, "..")
  for (const name of readdirSync(src, { recursive: true }) as string[]) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue
    const text = readFileSync(join(src, name), "utf8")
    if (/setCookie\(|cookieOptions/.test(text)) assert.doesNotMatch(text, /\bdomain\s*:/, `${name} sets a cookie and names a domain`)
  }
})

it("the app page may frame the plugin domain only when one is set", async t => {
  const dir = mkdtempSync(join(tmpdir(), "moyai-web-"))
  writeFileSync(join(dir, "index.html"), "<!doctype html>")
  const policy = async (preview?: string, plugin?: string) => {
    const app = Fastify()
    t.after(() => app.close())
    await registerStaticWeb(app, dir, preview, undefined, plugin)
    return (await app.inject({ url: "/" })).headers["content-security-policy"]
  }
  assert.equal(await policy(), "frame-src 'none'")
  assert.equal(await policy(undefined, "plugins.example.test"), "frame-src https://*.plugins.example.test")
  assert.equal(await policy("preview.example.test", "plugins.example.test"), "frame-src https://*.preview.example.test https://*.plugins.example.test")
})
