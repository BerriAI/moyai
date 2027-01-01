import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { MOYAI_SDK_VERSION, parseMoyaiPluginYaml, satisfiesVersionRange } from "./moyai-plugins.js"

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
    assert.throws(() => parseMoyaiPluginYaml(`${MANIFEST}permissions: all\n`), /Unrecognized key/)
    assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("MoyaiPlugin", "SandboxPlugin")), /kind/)
    assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("audit-log", "Audit Log")), /lowercase/)
    assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("^2.0.0", "latest")), /version range/)
    for (const entry of ["../outside.mjs", "/etc/passwd.js", "lib/../../x.js", "index.ts", "a\\b.js"]) {
      assert.throws(() => parseMoyaiPluginYaml(MANIFEST.replace("index.mjs", entry)), /entry/, entry)
    }
    assert.throws(() => parseMoyaiPluginYaml("- a list"), /YAML mapping/)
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
