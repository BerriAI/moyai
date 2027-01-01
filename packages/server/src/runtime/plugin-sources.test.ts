import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { loadConfig } from "../config.js"
import { parsePluginSources, pluginSourceAllowed } from "./plugin-sources.js"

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
})
