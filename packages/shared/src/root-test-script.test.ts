import { it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// Downstream workspaces resolve @moyai/shared through its dist/ exports, so the
// root test script must build @moyai/shared before running their tests.
it("root npm test builds @moyai/shared before downstream workspace tests", () => {
  const rootPackageJsonUrl = new URL("../../../package.json", import.meta.url)
  const root = JSON.parse(readFileSync(fileURLToPath(rootPackageJsonUrl), "utf8")) as {
    scripts?: Record<string, string>
  }
  const testScript = root.scripts?.test ?? ""

  const buildIndex = testScript.indexOf("build -w @moyai/shared")
  assert.notEqual(buildIndex, -1, `root test script must build @moyai/shared: ${testScript}`)

  for (const workspace of ["@moyai/runner", "@moyai/server", "@moyai/web"]) {
    const testIndex = testScript.indexOf(`test -w ${workspace}`)
    assert.notEqual(testIndex, -1, `root test script must run ${workspace} tests: ${testScript}`)
    assert.ok(
      buildIndex < testIndex,
      `@moyai/shared must build before ${workspace} tests: ${testScript}`,
    )
  }
})
