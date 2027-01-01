/**
 * Import boundary for @moyai/core and @moyai/durable (#2114): imports only point
 * down. Apps and plugins (Slack, Teams, GitHub, HTTP routes, the server and web
 * packages) build on these two packages, never the other way round, and core
 * never reaches up into durable.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join, relative, resolve, sep } from "node:path"
import ts from "typescript"

/** Workspace packages each guarded package may import. Anything else is an app or plugin. */
export const GUARDED_PACKAGES = {
  core: ["@moyai/shared"],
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

function importProblem(name, allowed, packageDir, file, specifier) {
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
  const dependency = packageName(specifier)
  if (dependency === `@moyai/${name}`) return undefined
  if (dependency.startsWith("@moyai/")) {
    if (allowed.includes(dependency)) return undefined
    return name === "core" && dependency === "@moyai/durable"
      ? "core may not import durable; imports only point down"
      : `${dependency} is an app or plugin package`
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

// import() and require() calls whose target is built at run time, such as
// import(new URL("../../server/src/routes/x.js", import.meta.url)). The check
// cannot read where they point, so guarded packages may not use them.
function computedImports(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.[cm]?[jt]sx$/.test(file) ? ts.ScriptKind.TSX : undefined)
  const found = []
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const loads = node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")
      const target = node.arguments[0]
      if (loads && target && !ts.isStringLiteralLike(target)) found.push(node.getText(source).replace(/\s+/g, " ").slice(0, 80))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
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
      // preProcessFile lists static imports, re-exports, type imports, dynamic
      // import() and require() without needing the program to typecheck.
      const text = readFileSync(file, "utf8")
      for (const call of computedImports(file, text)) {
        report(file, `${call}: the import target is computed, so it cannot be checked; import a fixed module name`)
      }
      const { importedFiles } = ts.preProcessFile(text, true, true)
      for (const { fileName } of importedFiles) {
        const problem = importProblem(name, allowed, packageDir, file, fileName)
        if (problem) report(file, `import "${fileName}": ${problem}`)
      }
    }
  }
  return violations
}
