import { it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

function readJson(relativePath: string): { scripts?: Record<string, string>; compilerOptions?: Record<string, unknown> } {
  const url = new URL(relativePath, import.meta.url)
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as ReturnType<typeof readJson>
}

// Workspace tests resolve internal packages through their dist/ exports:
// runner, server, and web tests import @moyai/shared, and server tests also
// import @moyai/runner, @moyai/core and @moyai/durable. Nothing imports @moyai/server, and web
// tests run from source, so the root test script must build these prerequisites,
// via one incremental tsc -b that follows the project-reference order, before
// any downstream workspace tests. After a full build (as in CI, where npm test
// runs concurrently with the web typecheck) the tsc -b must be a no-op, so it
// must not be forced.
it("root npm test builds @moyai/shared and @moyai/runner incrementally before downstream workspace tests", () => {
  const testScript = readJson("../../../package.json").scripts?.test ?? ""

  const buildIndex = testScript.indexOf("tsc -b packages/shared packages/runner")
  assert.notEqual(buildIndex, -1, `root test script must tsc -b the shared and runner projects: ${testScript}`)
  assert.ok(!testScript.includes("--force"), `prerequisite build must stay incremental (no --force): ${testScript}`)
  const build = testScript.slice(buildIndex, testScript.indexOf("&&", buildIndex))
  assert.ok(build.split(" ").includes("packages/core"), `root test script must tsc -b the core project with them: ${testScript}`)
  assert.ok(build.split(" ").includes("packages/durable"), `root test script must tsc -b the durable project with them: ${testScript}`)

  for (const workspace of ["@moyai/runner", "@moyai/server", "@moyai/web"]) {
    const testIndex = testScript.indexOf(`test -w ${workspace}`)
    assert.notEqual(testIndex, -1, `root test script must run ${workspace} tests: ${testScript}`)
    assert.ok(
      buildIndex < testIndex,
      `prerequisite build must come before ${workspace} tests: ${testScript}`,
    )
  }
})

// tsc -b decides a project is up to date by comparing inputs against the
// .tsbuildinfo file alone; it never checks that dist/ still exists. Keeping
// the build info inside dist/ makes "build info without outputs" impossible,
// so a non-forced tsc -b reliably re-emits after dist/ is removed.
it("test-prerequisite projects keep tsbuildinfo inside dist so deleting dist forces a rebuild", () => {
  for (const project of ["shared", "runner", "core", "durable"]) {
    const options = readJson(`../../${project}/tsconfig.json`).compilerOptions ?? {}
    assert.equal(
      options.tsBuildInfoFile,
      "dist/tsconfig.tsbuildinfo",
      `packages/${project} must emit tsbuildinfo under dist/`,
    )
  }
})
