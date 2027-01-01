import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { difference, snapshot } from "./api-snapshot.mjs"

/** A built package: an entry point, a type in a file of its own, and a file the entry point never reaches. */
function builtPackage(t) {
  const dir = mkdtempSync(join(tmpdir(), "moyai-api-snapshot-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = {
    "package.json": JSON.stringify({ name: "@moyai/core", types: "./dist/index.d.ts" }),
    "dist/index.d.ts": `import type { RunOptions } from "./options.js";\n/** Runs one turn. */\nexport declare function run(options: RunOptions): void;\nexport declare class Turn {\n    private secret;\n    stop(): void;\n}\n//# sourceMappingURL=index.d.ts.map\n`,
    "dist/options.d.ts": `export interface RunOptions {\n    prompt: string;\n}\n`,
    "dist/internal.d.ts": `export declare const secret: number;\n`,
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

function edit(dir, path, from, to) {
  const text = readFileSync(join(dir, path), "utf8")
  assert.ok(text.includes(from))
  writeFileSync(join(dir, path), text.replace(from, to))
}

test("the snapshot holds every declaration the entry point reaches, without comments", t => {
  const text = snapshot(builtPackage(t))
  assert.match(text, /\/\/ ---- dist\/index\.d\.ts\n.*\nexport declare function run\(options: RunOptions\): void;/)
  assert.match(text, /export declare class Turn \{\n {4}stop\(\): void;\n\}/, "private members are left out")
  assert.match(text, /\/\/ ---- dist\/options\.d\.ts\nexport interface RunOptions \{\n {4}prompt: string;/)
  assert.doesNotMatch(text, /secret|Runs one turn|sourceMappingURL/)
})

test("a comment or an unexported file may change, an exported declaration may not", t => {
  const dir = builtPackage(t)
  const before = snapshot(dir)
  edit(dir, "dist/index.d.ts", "Runs one turn.", "Runs exactly one turn.")
  edit(dir, "dist/internal.d.ts", "number", "string")
  assert.deepEqual(difference(before, snapshot(dir)), [])

  edit(dir, "dist/index.d.ts", "run(options", "start(options")
  assert.deepEqual(difference(before, snapshot(dir)), [
    "- export declare function run(options: RunOptions): void;",
    "+ export declare function start(options: RunOptions): void;",
  ])
  edit(dir, "dist/index.d.ts", "start(options", "run(options")
  edit(dir, "dist/options.d.ts", "prompt: string;", "prompt: string;\n    model: string;")
  assert.deepEqual(difference(before, snapshot(dir)), ["+     model: string;"])
  edit(dir, "dist/index.d.ts", "    private secret;", "    private secret;\n    private constructor();")
  assert.deepEqual(difference(before, snapshot(dir)), ["+     private constructor();", "+     model: string;"], "a private constructor takes `new` away")
  edit(dir, "dist/options.d.ts", "model: string;", "prompt: string;")
  assert.equal(difference(before, snapshot(dir)).length, 1, "a repeated line still counts as a change")
})

test("an unbuilt package is an error, not an empty snapshot", t => {
  const dir = builtPackage(t)
  rmSync(join(dir, "dist/options.d.ts"))
  assert.throws(() => snapshot(dir), /Build the package first/)
})
