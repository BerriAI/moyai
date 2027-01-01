import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// The files Moyai imports: everything in the plugin folder but its tests.
async function pluginFiles(dir = root) {
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(entries.map(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "test" || entry.name === "node_modules" ? [] : pluginFiles(path)
    return /\.[cm]?js$/.test(entry.name) ? [path] : []
  }))
  return nested.flat()
}

function importSpecifiers(source) {
  const patterns = [
    /\b(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ]
  return patterns.flatMap(pattern => [...source.matchAll(pattern)].map(match => match[1]))
}

/** Why the plugin may not import this, or undefined when it may. */
function importProblem(file, specifier) {
  if (specifier.startsWith("node:")) return undefined
  if (!specifier.startsWith(".")) {
    return specifier.startsWith("@moyai/") ? "Moyai code reaches a plugin through the setup argument, not an import" : "Moyai does not install packages for a plugin"
  }
  const target = relative(root, resolve(dirname(file), specifier)).split(sep)
  return target[0] === ".." || target[0] === "test" || target.includes("node_modules") ? "a relative import that leaves the plugin" : undefined
}

test("the plugin imports only Node built-ins and its own files", async () => {
  const files = await pluginFiles()
  assert.deepEqual(files.map(file => relative(root, file)).sort(), ["bash-policy.mjs", "index.mjs"])
  const problems = []
  for (const file of files) {
    for (const specifier of importSpecifiers(await readFile(file, "utf8"))) {
      const problem = importProblem(file, specifier)
      if (problem) problems.push(`${relative(root, file)} imports "${specifier}": ${problem}`)
    }
  }
  assert.deepEqual(problems, [])
})

test("package.json has no runtime dependency and only public Moyai packages for tests", async () => {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) assert.deepEqual(manifest[field] ?? {}, {})
  assert.deepEqual(Object.keys(manifest.devDependencies ?? {}), ["@moyai/core"])
})

test("the check catches internal imports", () => {
  const file = join(root, "index.mjs")
  const source = [
    'import { a } from "@moyai/server"',
    'import { HookRunner } from "@moyai/core"',
    'import c from "../../packages/server/src/runtime/plugin-host.js"',
    'export * from "@moyai/shared"',
    'const d = await import("@moyai/runner")',
    'const e = require("yaml")',
    'import "./test/plugin.test.mjs"',
  ].join("\n")
  const specifiers = importSpecifiers(source)
  assert.equal(specifiers.length, 7)
  for (const specifier of specifiers) assert.ok(importProblem(file, specifier), `expected a problem: ${specifier}`)
  for (const allowed of ["node:fs/promises", "./bash-policy.mjs"]) assert.equal(importProblem(file, allowed), undefined)
})
