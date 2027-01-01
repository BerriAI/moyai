import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, it } from "node:test"
import { loadConfig } from "../config.js"
import { GitPluginLoader } from "./git-plugin-loader.js"
import { parsePluginSources, pluginGitEnv, pluginSourceAllowed } from "./plugin-sources.js"

describe("plugin sources", () => {
  it("is empty by default, so no repository is allowed", () => {
    assert.deepEqual(loadConfig({}).pluginSources, [])
    assert.deepEqual(parsePluginSources(undefined), [])
    assert.deepEqual(parsePluginSources(" , \n"), [])
    assert.equal(pluginSourceAllowed([], "https://github.com/acme/tool"), false)
  })

  it("reads owner and repository entries from MOYAI_PLUGIN_SOURCES", () => {
    const { pluginSources } = loadConfig({ MOYAI_PLUGIN_SOURCES: "https://GitHub.com/acme, https://git.example.com:8443/team/sub/tool.git/\nhttps://github.com/solo/one" })
    assert.deepEqual(pluginSources, [
      { host: "github.com", path: "/acme" },
      { host: "git.example.com:8443", path: "/team/sub/tool" },
      { host: "github.com", path: "/solo/one" },
    ])
  })

  it("stops on an entry it cannot read", () => {
    const bad = [
      "http://github.com/acme", "github:acme/tool", "file:///srv/plugins", "/srv/plugins", "https://github.com", "https://github.com/",
      "https://user@github.com/acme", "https://user:pass@github.com/acme", "https://github.com/acme?x=1", "https://github.com/acme#x",
      "https://github.com/acme/../evil", "https://github.com/acme/%2e%2e/evil", "https://github.com//acme", "https://github.com/acme/.git",
      "https://github.com/ac me", "https://*.github.com/acme",
    ]
    for (const entry of bad) {
      assert.throws(() => parsePluginSources(entry), /MOYAI_PLUGIN_SOURCES entry 1 is not/, entry)
      assert.throws(() => loadConfig({ MOYAI_PLUGIN_SOURCES: `https://github.com/ok,${entry}` }), /MOYAI_PLUGIN_SOURCES entry 2 is not/, entry)
    }
    // A refused entry can be a clone URL with a password, so the message never repeats it.
    assert.throws(
      () => parsePluginSources("https://user:hunter2@github.com/acme"),
      (error: Error) => !error.message.includes("hunter2") && !error.message.includes("github.com/acme"),
    )
  })

  it("allows a repository only at or under a source, matched on the parsed URL", () => {
    const sources = parsePluginSources("https://github.com/acme,https://github.com/solo/one")
    const allowed = ["https://github.com/acme/tool", "https://github.com/acme/tool.git", "https://GITHUB.com/acme/tool/", "https://github.com/solo/one", "https://github.com/solo/one.git"]
    const refused = [
      "https://github.com/acme-evil/tool", "https://github.com/acmee", "https://github.com/solo/one-more", "https://github.com/solo",
      "https://github.com/Acme/tool", "https://github.com.evil.example/acme/tool", "https://evil.example/github.com/acme/tool",
      "https://github.com@evil.example/acme/tool", "https://github.com:444/acme/tool", "http://github.com/acme/tool", "github:acme/tool",
      "https://github.com/acme/../other/tool", "https://github.com/acme/%2e%2e/other", "https://github.com/acme/tool?ref=x",
      "https://github.com/acme/tool#x", "file:///github.com/acme/tool", "/github.com/acme/tool", "", "https://github.com/other/acme/tool",
    ]
    for (const url of allowed) assert.equal(pluginSourceAllowed(sources, url), true, url)
    for (const url of refused) assert.equal(pluginSourceAllowed(sources, url), false, url)
  })

  it("does not follow a redirect when fetching plugin code", async t => {
    const hits: string[] = []
    const server = createServer((request, response) => {
      hits.push(request.url ?? "")
      if (request.url?.startsWith("/moved/")) return void response.writeHead(404).end()
      response.writeHead(302, { location: `/moved${request.url}` }).end()
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    t.after(() => server.close())
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/acme/tool`

    await assert.rejects(new GitPluginLoader({ env: pluginGitEnv({}) }).loadMoyaiPlugin({ repoUrl: url }), /Failed to fetch plugin repo/)
    assert.deepEqual(hits.filter(hit => hit.startsWith("/moved/")), [])
    // Without the setting Git does follow it, which is what the check above guards against.
    await assert.rejects(new GitPluginLoader().loadMoyaiPlugin({ repoUrl: url }), /Failed to fetch plugin repo/)
    assert.ok(hits.some(hit => hit.startsWith("/moved/")), hits.join("\n"))
  })

  it("adds the redirect setting after Git settings the server already has", () => {
    assert.deepEqual(pluginGitEnv({}), { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.followRedirects", GIT_CONFIG_VALUE_0: "false" })
    assert.deepEqual(
      pluginGitEnv({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.proxy", GIT_CONFIG_VALUE_0: "http://proxy:3128", GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "true" }),
      { GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "http.followRedirects", GIT_CONFIG_VALUE_2: "false" },
    )
    for (const count of ["", "0", "-1", "many"]) assert.equal(pluginGitEnv({ GIT_CONFIG_COUNT: count }).GIT_CONFIG_COUNT, "1", count)
  })
})
