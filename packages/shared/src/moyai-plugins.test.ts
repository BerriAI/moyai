import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { MOYAI_SDK_VERSION, isMoyaiPluginPermission, parseMoyaiPluginYaml, satisfiesVersionRange } from "./moyai-plugins.js"

const MANIFEST = `
apiVersion: moyai.ai/v1
kind: MoyaiPlugin
id: audit-log
name: Audit log
version: 1.0.0
sdk: ^2.0.0
entry: index.mjs
`

describe("moyai-plugin.yaml", () => {
  it("parses a valid manifest", () => {
    assert.deepEqual(parseMoyaiPluginYaml(MANIFEST), {
      apiVersion: "moyai.ai/v1",
      kind: "MoyaiPlugin",
      id: "audit-log",
      name: "Audit log",
      description: "",
      version: "1.0.0",
      sdk: "^2.0.0",
      entry: "index.mjs",
    })
  })

  it("refuses missing, unknown and unsafe fields", () => {
    const without = (field: string) => MANIFEST.split("\n").filter(line => !line.startsWith(`${field}:`)).join("\n")
    for (const field of ["apiVersion", "kind", "id", "name", "version", "sdk", "entry"]) {
      assert.throws(() => parseMoyaiPluginYaml(without(field)), new RegExp(field), `${field} is required`)
    }
    assert.throws(() => parseMoyaiPluginYaml(`${MANIFEST}trusted: true\n`), /Unrecognized key/, "a manifest cannot ask to be trusted")
    assert.throws(() => parseMoyaiPluginYaml(`${MANIFEST}permissions: all\n`), /permissions/)
    assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("MoyaiPlugin", "SandboxPlugin")), /kind/)
    assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("audit-log", "Audit Log")), /lowercase/)
    assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("^2.0.0", "latest")), /version range/)
    for (const entry of ["../outside.mjs", "/etc/passwd.js", "lib/../../x.js", "index.ts", "a\\b.js"]) {
      assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("index.mjs", entry)), /entry/, entry)
    }
    assert.throws(() => parseMoyaiPluginYaml("- a list"), /YAML mapping/)
  })
})

describe("moyai-plugin.yaml permissions and web panels", () => {
  const WEB = `${MANIFEST}permissions:
  - ui.slot:session.sidePanel
  - session.read.meta
web:
  panels:
    - slot: session.sidePanel
      id: notes
      title: Review notes
      page: web/panel.html
`

  it("parses the permissions a plugin asks for and the panels it draws", () => {
    const manifest = parseMoyaiPluginYaml(WEB)
    assert.deepEqual(manifest.permissions, ["ui.slot:session.sidePanel", "session.read.meta"])
    assert.deepEqual(manifest.web, { panels: [{ slot: "session.sidePanel", id: "notes", title: "Review notes", page: "web/panel.html" }] })
    assert.equal(parseMoyaiPluginYaml(MANIFEST).permissions, undefined, "nothing is asked for by default")
  })

  it("knows only the permissions in the security model", () => {
    for (const permission of ["harness.register", "hooks.before.tool", "ui.theme", "viewer.read", "session.read.meta", "session.read.transcript",
      "session.prompt", "ui.slot:nav.tab", "net.fetch:https://api.example.com", "net.fetch:https://api.example.com:8443"]) {
      assert.ok(isMoyaiPluginPermission(permission), permission)
    }
    for (const permission of ["", "all", "*", "session.read", "session.read.token", "credentials.read", "admin", "trusted", "ui.slot:", "ui.slot:everything",
      "net.fetch:", "net.fetch:*", "net.fetch:http://api.example.com", "net.fetch:https://api.example.com/", "net.fetch:https://api.example.com/v1",
      "net.fetch:https://user@api.example.com", "net.fetch:https://*.example.com", "net.fetch:HTTPS://API.example.com", "net.fetch:https://api.example.com:443", "net.fetch:https://api_example.com", "net.fetch:https://192.168.1.1", "net.fetch:https://169.254.169.254", "net.fetch:https://[2606:4700:4700::1111]",
      "net.fetch:https://localhost", "net.fetch:https://intranet", "Session.Read.Meta"]) {
      assert.equal(isMoyaiPluginPermission(permission), false, permission)
    }
  })

  it("refuses an unknown or repeated permission, so a typo is never a silent grant", () => {
    assert.throws(() => parseMoyaiPluginYaml(WEB.replace("session.read.meta", "session.read.everything")), /Unknown permission/)
    assert.throws(() => parseMoyaiPluginYaml(WEB.replace("session.read.meta", "ui.slot:session.sidePanel")), /listed twice/)
  })

  it("refuses a panel whose slot the manifest did not ask for", () => {
    assert.throws(() => parseMoyaiPluginYaml(WEB.replace("  - ui.slot:session.sidePanel\n", "")), /ui\.slot:session\.sidePanel/)
    assert.throws(() => parseMoyaiPluginYaml(WEB.replace("permissions:\n  - ui.slot:session.sidePanel\n  - session.read.meta\n", "")), /ui\.slot:session\.sidePanel/)
  })

  it("refuses a panel outside the plugin folder, in another slot, or with unknown fields", () => {
    for (const page of ["../panel.html", "/srv/panel.html", "web/../../panel.html", "web/panel.js", "https://evil.example/panel.html", "a\\\\b.html", ".hidden/panel.html", "web/.panel.html", "web//panel.html", "web/panel.html?x=1"]) {
      assert.throws(() => parseMoyaiPluginYaml(WEB.replace("web/panel.html", page)), /page/, page)
    }
    assert.throws(() => parseMoyaiPluginYaml(WEB.replace("slot: session.sidePanel", "slot: nav.tab")), /slot/)
    assert.throws(() => parseMoyaiPluginYaml(WEB.replace("title: Review notes", "title: Review notes\n      trusted: true")), /Unrecognized key/)
    assert.throws(() => parseMoyaiPluginYaml(`${WEB}    - slot: session.sidePanel\n      id: notes\n      title: Again\n      page: web/again.html\n`), /same id/)
    assert.throws(() => parseMoyaiPluginYaml(WEB.replace(/  panels:[\s\S]*$/, "  panels: []\n")), /panels/)
  })
})

describe("satisfiesVersionRange", () => {
  it("checks plugins against the version this package ships as", () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
    assert.equal(MOYAI_SDK_VERSION, version)
  })

  it("matches the npm range forms a plugin can declare", () => {
    const cases: Array<[version: string, range: string, expected: boolean]> = [
      ["2.0.0", "^2.0.0", true],
      ["2.4.1", "^2.0.0", true],
      ["3.0.0", "^2.0.0", false],
      ["1.9.9", "^2.0.0", false],
      ["2.0.0", "^2", true],
      ["0.3.5", "^0.3.1", true],
      ["0.4.0", "^0.3.1", false],
      ["0.0.4", "^0.0.3", false],
      ["2.1.9", "~2.1.0", true],
      ["2.2.0", "~2.1.0", false],
      ["2.5.0", "2.x", true],
      ["3.0.0", "2", false],
      ["2.1.7", "2.1.x", true],
      ["2.0.0", "2.0.0", true],
      ["2.0.1", "=2.0.0", false],
      ["2.3.0", ">=2.1.0 <3.0.0", true],
      ["3.0.0", ">=2.1.0 <3.0.0", false],
      ["2.0.0", ">2.0.0", false],
      ["2.0.0", "<=2.0.0", true],
      ["3.1.0", "^1.0.0 || ^3.0.0", true],
      ["2.0.0", "^1.0.0 || ^3.0.0", false],
      ["9.9.9", "*", true],
      ["2.0.0-nightly.4", "^2.0.0", true],
      ["2.0.0-rc.1+build.7", "^2.0.0", true],
      ["2.0.0+sha.abc", "2.0.0", true],
      ["2.0.0-", "^2.0.0", false],
      ["2.0.0+garbage!", "^2.0.0", false],
      ["2.0.0-rc..1", "^2.0.0", false],
      ["2.0.0+", "*", false],
      ["2.0", "^2.0.0", false],
      ["unknown", "*", false],
      ["2.0.0", "latest", false],
      ["2.0.0", ">=2", false],
      ["2.0.0", "", false],
      ["2.0.0", "^2.0.0 ||", false],
    ]
    for (const [version, range, expected] of cases) {
      assert.equal(satisfiesVersionRange(version, range), expected, `${version} in "${range}"`)
    }
  })
})
