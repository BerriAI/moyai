import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import { loadConfigFromFile } from "vite"
import { Markdown as LazyMarkdown, loadMarkdown } from "../src/components/LazyMarkdown"
import { Markdown } from "../src/components/Markdown"

const src = resolve(import.meta.dirname, "../src")
const ui = resolve(import.meta.dirname, "../ui")

function sourceFile(base: string) {
  return [base, base + ".ts", base + ".tsx", resolve(base, "index.ts"), resolve(base, "index.tsx")].find(path => /\.tsx?$/.test(path) && existsSync(path))
}

/** What a module imports when it is evaluated: files of this package by path, packages by name. Type imports and `import()` are left out. */
function staticImports(path: string): string[] {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest)
  const found: string[] = []
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (ts.isExportDeclaration(statement) ? statement.isTypeOnly : statement.importClause?.isTypeOnly) continue
    const names = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : statement.exportClause
    if (names && (ts.isNamedImports(names) || ts.isNamedExports(names)) && !(ts.isImportDeclaration(statement) && statement.importClause?.name)
      && names.elements.length > 0 && names.elements.every(element => element.isTypeOnly)) continue
    const name = statement.moduleSpecifier.text
    if (name.startsWith(".")) found.push(sourceFile(resolve(dirname(path), name)) ?? (name.endsWith(".css") ? resolve(dirname(path), name) : name))
    else if (name.startsWith("@/")) found.push(sourceFile(resolve(ui, name.slice(2))) ?? name)
    else found.push(name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/"))
  }
  return found
}

/** Every module the entry evaluates before it can draw, each with the module that first imported it. */
function entryGraph() {
  const entry = resolve(src, "main.tsx")
  const importer = new Map<string, string | null>([[entry, null]])
  const queue = [entry]
  for (let path = queue.pop(); path; path = queue.pop()) {
    for (const found of staticImports(path)) {
      if (importer.has(found)) continue
      importer.set(found, path)
      if (/\.tsx?$/.test(found)) queue.push(found)
    }
  }
  return importer
}

function chain(importer: Map<string, string | null>, name: string) {
  const steps = []
  for (let at: string | null | undefined = name; at; at = importer.get(at)) steps.push(at.startsWith("/") ? relative(src, at) : at)
  return steps.reverse().join(" > ")
}

// A cold load downloads and runs everything main.tsx imports statically before Home can draw. These are large and
// Home shows none of them, so each must stay behind an import() that runs when it is first needed.
test("the first screen loads without the tab pages, the transcript or the Markdown parser", () => {
  const importer = entryGraph()
  assert.ok(importer.has(resolve(src, "components/SessionView.tsx")), "the walk follows main.tsx into its components")
  const deferred = [
    "components/Markdown.tsx", "components/Transcript.tsx", "components/ArtifactPanel.tsx", "components/PullRequestPanel.tsx",
    "components/KanbanBoard.tsx", "components/AutomationsPage.tsx", "components/ArtifactLibrary.tsx", "components/Skills.tsx",
    "components/AgentsPanel.tsx", "components/ConnectorsPanel.tsx", "components/Connections.tsx", "components/Settings.tsx",
  ]
  for (const file of deferred) {
    const path = resolve(src, file)
    assert.ok(existsSync(path), `${file} exists`)
    assert.ok(!importer.has(path), `${file} is imported statically: ${chain(importer, path)}`)
  }
  for (const name of ["react-markdown", "remark-gfm", "remark-breaks", "rehype-raw", "rehype-sanitize", "pdfjs-dist", "@novnc/novnc", "lexical", "@lexical/react"]) {
    assert.ok(!importer.has(name), `${name} is imported statically: ${chain(importer, name)}`)
  }
})

// A stylesheet that arrives with a later chunk comes after every rule already loaded, and is missing until then. Pages
// share rules (a chip in the transcript is styled by the Files panel's stylesheet), so these stay in the first one.
test("the stylesheets of pages that load later are still part of the first stylesheet", () => {
  const importer = entryGraph()
  const pages = ["Transcript", "ArtifactPanel", "PullRequestPanel", "KanbanBoard", "AutomationsPage", "ArtifactLibrary", "Skills", "AgentsPanel", "ConnectorsPanel", "Connections"]
  const seen = new Set<string>()
  const queue = pages.map(page => resolve(src, "components", page + ".tsx"))
  for (let path = queue.pop(); path; path = queue.pop()) {
    for (const found of staticImports(path)) {
      if (seen.has(found)) continue
      seen.add(found)
      if (/\.tsx?$/.test(found)) queue.push(found)
    }
  }
  const sheets = [...seen].filter(path => path.endsWith(".css"))
  assert.ok(sheets.length >= 7, `found the pages' stylesheets, got ${sheets.length}`)
  for (const sheet of sheets) assert.ok(importer.has(sheet), `${relative(src, sheet)} only loads with a later page`)
})

test("Markdown on the first screen draws nothing until the renderer arrives, then draws at once", async () => {
  const props = { text: "**bold** and `code`" }
  assert.equal(renderToStaticMarkup(createElement(LazyMarkdown, props)), "")
  await loadMarkdown()
  const markup = renderToStaticMarkup(createElement(LazyMarkdown, props))
  assert.match(markup, /<strong>bold<\/strong>/)
  assert.equal(markup, renderToStaticMarkup(createElement(Markdown, props)))
})

test("the build drops the YAML parser unless the web app itself uses it", async () => {
  const loaded = await loadConfigFromFile({ command: "build", mode: "production" }, resolve(src, "vite.config.ts"))
  const treeshake = loaded?.config.build?.rollupOptions?.treeshake
  assert.ok(treeshake && typeof treeshake === "object" && typeof treeshake.moduleSideEffects === "function")
  const keeps = (id: string) => (treeshake.moduleSideEffects as (id: string, external: boolean) => boolean)(id, false)
  assert.equal(keeps("/repo/node_modules/yaml/browser/dist/index.js"), false)
  // Everything else keeps Rollup's default, so stylesheets and modules that run code on import still load.
  assert.equal(keeps("/repo/node_modules/react-dom/client.js"), true)
  assert.equal(keeps(resolve(src, "style.css")), true)
  assert.equal(keeps("/repo/node_modules/yaml-front-matter/index.js"), true)
})
