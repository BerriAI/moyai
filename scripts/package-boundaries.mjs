/**
 * Import boundary for @moyai/core and @moyai/durable (#2114): imports only point
 * down. Apps and plugins (Slack, Teams, GitHub, HTTP routes, the server and web
 * packages) build on these two packages, never the other way round, and core
 * never reaches up into durable.
 *
 * It reads imports, requires and triple-slash references as they are written.
 * It is a guard against a wrong import landing by accident, not a sandbox: code
 * written to hide a load (eval, new Function, a loader hook) is out of scope.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join, relative, resolve, sep, win32 } from "node:path"
import ts from "typescript"

/**
 * Workspace packages each guarded package may import. ARCHITECTURE.md rule 1:
 * core imports nothing else in this repo.
 */
export const GUARDED_PACKAGES = {
  core: [],
  durable: ["@moyai/core", "@moyai/shared", "@moyai/runner"]
}

// A file or folder inside a guarded package named for an app surface, such as
// slack/, teams/, routes/, github.ts or github-pull-request.ts.
const APP_PATH_SEGMENT = /^(slack|teams|github|routes)([-._]|$)/i
// A third-party package that only an app surface needs, such as @slack/web-api.
const APP_DEPENDENCY = /slack|teams|github|octokit|botbuilder/i
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

function sourceFiles(directory) {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "dist") return []
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return SOURCE_FILE.test(entry.name) ? [path] : []
  })
}

function packageName(specifier) {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]
}

function appSegment(path) {
  return path.split(/[\\/]/).find((segment) => APP_PATH_SEGMENT.test(segment))
}

function importProblem(name, allowed, packageDir, file, written) {
  // "..\\..\\server" leaves the package on Windows, and "./slack?raw" still loads ./slack.
  const specifier = written.startsWith(".") ? written.replace(/\\/g, "/").replace(/[?#].*$/, "") : written
  if (win32.isAbsolute(specifier) && !specifier.startsWith("/")) return "absolute paths cannot be checked; import a package or a relative file"
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const target = resolve(dirname(file), specifier)
    const inside = relative(packageDir, target)
    if (inside.startsWith("..") || resolve(packageDir, inside) !== target) {
      return "reaches outside the package; import a package by name instead"
    }
    const segment = appSegment(inside)
    return segment ? `imports app code (${segment})` : undefined
  }
  if (isBuiltin(specifier)) return undefined
  // A file:, data: or https: URL or a "#name" alias from package.json "imports"
  // can resolve to any module, so neither says what it loads.
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return "URL imports cannot be checked; import a package or a relative file"
  if (specifier.startsWith("#")) return 'package.json "imports" aliases cannot be checked; import the module by name'
  const dependency = packageName(specifier)
  if (dependency === `@moyai/${name}`) return undefined
  if (dependency.startsWith("@moyai/")) {
    if (allowed.includes(dependency)) return undefined
    if (name === "core" && dependency === "@moyai/durable") return "core may not import durable; imports only point down"
    return name === "core" ? `core imports nothing else in this repo, and ${dependency} is in this repo` : `${dependency} is an app or plugin package`
  }
  return APP_DEPENDENCY.test(dependency) ? `${dependency} belongs to an app or plugin` : undefined
}

// A dependency is judged by its name and by what it installs, so an alias such
// as "client": "npm:@slack/web-api@^8" or a path into another package cannot hide
// it. Only registry versions and npm aliases say what they install; a path, git
// or URL spec ("../server", "file:../server", "github:org/repo") does not.
function dependencyProblem(name, allowed, packageDir, manifestPath, dependency, spec) {
  const byName = importProblem(name, allowed, packageDir, manifestPath, dependency)
  if (byName) return byName
  if (spec.startsWith("npm:")) {
    const target = spec.slice("npm:".length).replace(/(?!^)@[^/]*$/, "")
    const byTarget = importProblem(name, allowed, packageDir, manifestPath, target)
    return byTarget ? `it is an alias for ${target}; ${byTarget}` : undefined
  }
  // npm reads a spec as a local file when it looks like a path or ends in a tarball suffix.
  const fromRegistry = !/[/\\:]/.test(spec) && !spec.startsWith(".") && !/\.(tgz|tar|tar\.gz)$/i.test(spec)
  return fromRegistry ? undefined : `"${spec}" is not a registry version; depend on a package by name and version`
}

// Module loads that ts.preProcessFile does not list. "hidden" are loads whose
// target the check cannot read: a target built at run time, such as
// import(new URL("../../server/src/routes/x.js", import.meta.url)), or a
// require made by createRequire. "fixed" are the targets written as a string
// in import(), require() and module.require() calls, however they are wrapped.
function otherLoads(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.[cm]?[jt]sx$/.test(file) ? ts.ScriptKind.TSX : undefined)
  const hidden = []
  const fixed = []
  const shown = (node) => node.getText(source).replace(/\s+/g, " ").slice(0, 80)
  // The name read by x.name or x["name"], and by { name } in an import, an export or a destructuring.
  const memberName = (node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node) || ts.isBindingElement(node)) return (node.propertyName ?? node.name).text
    return undefined
  }
  const visit = (node) => {
    // Only a reference to the loader counts. The word in a string or a comment does not.
    if (memberName(node) === "createRequire") hidden.push(`${shown(node)}: createRequire hides what it loads; use import`)
    if (ts.isCallExpression(node)) {
      // (require)("x"), require!("x") and require?.("x") all load "x".
      const callee = ts.skipOuterExpressions(node.expression)
      const moduleRequire =
        memberName(callee) === "require" && ts.isIdentifier(ts.skipOuterExpressions(callee.expression)) && ts.skipOuterExpressions(callee.expression).text === "module"
      const loads = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require") || moduleRequire
      const target = node.arguments[0]
      if (loads && target && ts.isStringLiteralLike(target)) fixed.push(target.text)
      else if (loads && target) hidden.push(`${shown(node)}: the import target is computed, so it cannot be checked; import a fixed module name`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { hidden, fixed }
}

/** Returns one line per forbidden import under `<root>/packages/{core,durable}`. */
export function findBoundaryViolations(root) {
  const violations = []
  for (const [name, allowed] of Object.entries(GUARDED_PACKAGES)) {
    const packageDir = join(root, "packages", name)
    const report = (file, detail) => violations.push(`${relative(root, file).split(sep).join("/")}: ${detail}`)

    const manifestPath = join(packageDir, "package.json")
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
      if (manifest.imports) report(manifestPath, '"imports" aliases cannot be checked; import modules by name')
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        for (const [dependency, spec] of Object.entries(manifest[field] ?? {})) {
          const problem = dependencyProblem(name, allowed, packageDir, manifestPath, dependency, String(spec))
          if (problem) report(manifestPath, `${field} lists "${dependency}": ${problem}`)
        }
      }
    }

    for (const file of sourceFiles(packageDir)) {
      const segment = appSegment(relative(packageDir, file))
      if (segment) report(file, `app code (${segment}) may not live in @moyai/${name}`)
      // preProcessFile lists static imports, re-exports, type imports and fixed
      // import() and require() targets without needing the program to typecheck.
      const text = readFileSync(file, "utf8")
      const { hidden, fixed } = otherLoads(file, text)
      for (const detail of hidden) report(file, detail)
      // Triple-slash directives load code too: path references name a file next
      // to this one, type references name a package.
      const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(text, true, true)
      const specifiers = new Set([
        ...importedFiles.map((entry) => entry.fileName),
        ...fixed,
        ...referencedFiles.map((entry) => (/^[./]/.test(entry.fileName) || win32.isAbsolute(entry.fileName) ? entry.fileName : `./${entry.fileName}`)),
        ...typeReferenceDirectives.map((entry) => entry.fileName)
      ])
      for (const specifier of specifiers) {
        const problem = importProblem(name, allowed, packageDir, file, specifier)
        if (problem) report(file, `import "${specifier}": ${problem}`)
      }
    }
  }
  return violations
}
