import { it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// Workspace tests resolve internal packages through their dist/ exports:
// runner, server, and web tests import @moyai/shared, and server tests also
// import @moyai/runner. Nothing imports @moyai/server, and web tests run from
// source, so the root test script must build exactly @moyai/shared then
// @moyai/runner (dependency order) before any downstream workspace tests.
it("root npm test builds @moyai/shared then @moyai/runner before downstream workspace tests", () => {
  const rootPackageJsonUrl = new URL("../../../package.json", import.meta.url)
  const root = JSON.parse(readFileSync(fileURLToPath(rootPackageJsonUrl), "utf8")) as {
    scripts?: Record<string, string>
  }
  const testScript = root.scripts?.test ?? ""

  const sharedBuildIndex = testScript.indexOf("build -w @moyai/shared")
  assert.notEqual(sharedBuildIndex, -1, `root test script must build @moyai/shared: ${testScript}`)
  const runnerBuildIndex = testScript.indexOf("build -w @moyai/runner")
  assert.notEqual(runnerBuildIndex, -1, `root test script must build @moyai/runner: ${testScript}`)
  assert.ok(
    sharedBuildIndex < runnerBuildIndex,
    `@moyai/shared must build before @moyai/runner, which depends on it: ${testScript}`,
  )

  for (const workspace of ["@moyai/runner", "@moyai/server", "@moyai/web"]) {
    const testIndex = testScript.indexOf(`test -w ${workspace}`)
    assert.notEqual(testIndex, -1, `root test script must run ${workspace} tests: ${testScript}`)
    assert.ok(
      runnerBuildIndex < testIndex,
      `prerequisite builds must come before ${workspace} tests: ${testScript}`,
    )
  }
})
