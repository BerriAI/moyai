import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { findBoundaryViolations } from "./package-boundaries.mjs"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")

function violationsFor(files) {
  const root = mkdtempSync(join(tmpdir(), "moyai-boundaries-"))
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    return findBoundaryViolations(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("@moyai/core and @moyai/durable import no app or plugin code", () => {
  assert.deepEqual(findBoundaryViolations(repoRoot), [])
})

test("imports that point down are allowed", () => {
  assert.deepEqual(
    violationsFor({
      "packages/core/src/index.ts": 'import { readFile } from "node:fs/promises"\nimport { z } from "zod"\nexport * from "./run.js"\nexport const fs = await import("node:fs")\nexport const load = () => import(`./run.js`)\n',
      "packages/core/src/names.ts": 'export const name = "createRequire"\nexport const registry = { require: (id: string) => id }\nexport const pick = (id: string) => registry.require(id)\nexport const text = await import("./run.js?raw")\n',
      "packages/core/src/types.ts": '/// <reference path="run.ts" />\n/// <reference types="node" />\nexport {}\n',
      "packages/core/src/run.ts": "export {}\n",
      "packages/durable/package.json": JSON.stringify({ dependencies: { "@moyai/core": "*", pg: "^8.0.0", zod3: "npm:zod@^3.24.2", ws: "8.23.2", yaml: "~2.9.1", undici: ">=7.30.1 <8", tsx: "latest" } }),
      "packages/durable/src/index.ts": 'import "@moyai/core"\nimport "@moyai/shared/mcp-http"\nimport "@moyai/runner"\nimport "./sessions/team-aliases.js"\n'
    }),
    []
  )
})

const forbidden = {
  "core importing durable": ["packages/core/src/index.ts", 'import { sessions } from "@moyai/durable"\n'],
  "core importing shared": ["packages/core/src/index.ts", 'import { DEFAULT_HARNESSES } from "@moyai/shared"\n'],
  "core importing a type from shared": ["packages/core/src/index.ts", 'import type { Run } from "@moyai/shared"\n'],
  "core importing a shared subpath": ["packages/core/src/index.ts", 'export * from "@moyai/shared/mcp-http"\n'],
  "core importing the runner": ["packages/core/src/index.ts", 'import "@moyai/runner"\n'],
  "shared listed as a core dependency": ["packages/core/package.json", JSON.stringify({ dependencies: { "@moyai/shared": "*" } })],
  "core importing the server": ["packages/core/src/index.ts", 'import "@moyai/server"\n'],
  "durable importing the web app": ["packages/durable/src/index.ts", 'export * from "@moyai/web"\n'],
  "durable importing the Slack SDK": ["packages/durable/src/deep/file.ts", 'import { WebClient } from "@slack/web-api"\n'],
  "core importing Octokit": ["packages/core/src/index.ts", 'const { Octokit } = await import("@octokit/rest")\n'],
  "durable requiring the Teams SDK": ["packages/durable/src/index.cjs", 'const teams = require("@microsoft/teams-js")\n'],
  "a type-only import of app code": ["packages/core/src/index.ts", 'import type { App } from "@moyai/server"\n'],
  "a relative import of server Slack code": ["packages/durable/src/index.ts", 'import "../../server/src/slack/index.js"\n'],
  "a relative import of server routes": ["packages/core/src/index.ts", 'import "../../server/src/routes/sessions.js"\n'],
  "a local routes folder": ["packages/durable/src/index.ts", 'import "./routes/sessions.js"\n'],
  "a local GitHub module": ["packages/durable/src/index.ts", 'import { pr } from "./github-pull-request.js"\n'],
  "a local Teams folder": ["packages/core/src/index.ts", 'import "./teams/index.js"\n'],
  "app code that nothing imports yet": ["packages/durable/src/slack/events.ts", "export {}\n"],
  "an app dependency in package.json": ["packages/core/package.json", JSON.stringify({ dependencies: { "@slack/web-api": "^8.0.0" } })],
  "an aliased app dependency in package.json": ["packages/durable/package.json", JSON.stringify({ dependencies: { client: "npm:@slack/web-api@^8.0.0" } })],
  "an aliased app package in package.json": ["packages/core/package.json", JSON.stringify({ devDependencies: { up: "npm:@moyai/server" } })],
  "a local path dependency in package.json": ["packages/core/package.json", JSON.stringify({ dependencies: { up: "file:../server" } })],
  "a bare relative path dependency": ["packages/durable/package.json", JSON.stringify({ dependencies: { up: "../server" } })],
  "a home directory path dependency": ["packages/durable/package.json", JSON.stringify({ dependencies: { up: "~/moyai/packages/server" } })],
  "an absolute path dependency": ["packages/core/package.json", JSON.stringify({ optionalDependencies: { up: "/app/packages/server" } })],
  "a bare tarball dependency": ["packages/durable/package.json", JSON.stringify({ dependencies: { up: "server.tgz" } })],
  "a bare tar.gz dependency": ["packages/core/package.json", JSON.stringify({ dependencies: { up: "server-2.0.0.tar.gz" } })],
  "a dynamic import of a URL": ["packages/durable/src/index.ts", 'await import(new URL("../../server/src/routes/sessions.js", import.meta.url).href)\n'],
  "a dynamic import of a variable": ["packages/core/src/index.ts", 'const name = "@slack/" + "web-api"\nexport const sdk = await import(name)\n'],
  "a dynamic import of a template": ["packages/core/src/run.tsx", 'export const load = (app: string) => import(`@moyai/${app}`)\n'],
  "a require of a computed path": ["packages/durable/src/index.cjs", 'module.exports = require(["..", "..", "server"].join("/"))\n'],
  "a fixed template import of app code": ["packages/core/src/index.ts", 'await import(`@moyai/server`)\n'],
  "a file URL import": ["packages/durable/src/index.ts", 'import "file:///app/packages/server/src/slack/index.js"\n'],
  "a data URL import": ["packages/core/src/index.ts", 'await import("data:text/javascript,import \'@slack/web-api\'")\n'],
  "an https URL import": ["packages/core/src/index.ts", 'import sdk from "https://esm.sh/@slack/web-api"\n'],
  "a package.json imports alias in source": ["packages/durable/src/index.ts", 'import { WebClient } from "#chat"\n'],
  "a package.json imports field": ["packages/core/package.json", JSON.stringify({ imports: { "#chat": "@slack/web-api" } })],
  "a createRequire load": ["packages/durable/src/index.ts", 'import { createRequire } from "node:module"\n'],
  "a module.require of app code": ["packages/durable/src/index.cjs", 'exports.sdk = module.require("@slack/web-api")\n'],
  "a computed module.require": ["packages/durable/src/index.cjs", 'exports.load = (name) => module.require(name)\n'],
  "a triple-slash path reference to app code": ["packages/core/src/index.ts", '/// <reference path="../../server/src/routes/sessions.ts" />\nexport {}\n'],
  "a triple-slash types reference to an app package": ["packages/core/src/index.ts", '/// <reference types="@moyai/server" />\nexport {}\n'],
  "a bracket require of app code": ["packages/durable/src/index.cjs", 'exports.sdk = module["require"]("@slack/web-api")\n'],
  "a computed bracket require": ["packages/durable/src/index.cjs", 'exports.load = (name) => module["require"](name)\n'],
  "createRequire read by string": ["packages/durable/src/index.ts", 'import * as nodeModule from "node:module"\nexport const make = nodeModule["createRequire"]\n'],
  "createRequire imported by string name": ["packages/durable/src/index.ts", 'import { "createRequire" as make } from "node:module"\nexport { make }\n'],
  "a drive-letter path reference": ["packages/core/src/index.ts", '/// <reference path="C:/app/packages/server/src/index.ts" />\nexport {}\n'],
  "a drive-letter import": ["packages/core/src/index.ts", 'import "C:\\\\app\\\\packages\\\\server\\\\src\\\\index.js"\n'],
  "createRequire taken from a dynamic import": ["packages/durable/src/index.ts", 'export const { createRequire: make } = await import("node:module")\n'],
  "createRequire re-exported": ["packages/durable/src/index.ts", 'export { createRequire } from "node:module"\n'],
  "createRequire re-exported under another name": ["packages/durable/src/index.ts", 'export { createRequire as make } from "node:module"\n'],
  "a parenthesized require of app code": ["packages/durable/src/index.cjs", 'exports.sdk = (require)("@slack/web-api")\n'],
  "an optional-call require of app code": ["packages/durable/src/index.cjs", 'exports.sdk = require?.("@slack/web-api")\n'],
  "a non-null require of app code": ["packages/durable/src/index.cts", 'export const sdk = require!("@slack/web-api")\n'],
  "a parenthesized module.require of app code": ["packages/durable/src/index.cjs", 'exports.sdk = (module.require)("@moyai/server")\n'],
  "a backslash path out of the package": ["packages/durable/src/index.cjs", 'exports.up = require("..\\\\..\\\\server\\\\src\\\\index.js")\n'],
  "a local app module with a query suffix": ["packages/core/src/index.ts", 'import text from "./slack?raw"\n'],
  "a local app module with a hash suffix": ["packages/core/src/index.ts", 'import view from "./routes#view"\n'],
  "a git dependency": ["packages/core/package.json", JSON.stringify({ dependencies: { sdk: "github:slackapi/node-slack-sdk" } })],
  "a URL dependency": ["packages/core/package.json", JSON.stringify({ dependencies: { sdk: "https://example.com/sdk.tgz" } })],
  "durable listed as a core dependency": ["packages/core/package.json", JSON.stringify({ dependencies: { "@moyai/durable": "*" } })]
}

for (const [name, [path, content]] of Object.entries(forbidden)) {
  test(`fails on ${name}`, () => {
    const violations = violationsFor({ [path]: content })
    assert.equal(violations.length, 1, violations.join("\n"))
    assert.ok(violations[0].startsWith(`${path}: `), violations[0])
  })
}
