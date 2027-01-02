import { execFileSync } from "node:child_process"
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build as bundle } from "esbuild"
import { build } from "./build.mjs"

/**
 * Builds the npm package that runs Moyai on one machine with nothing else installed:
 *
 *   node scripts/local/pack.mjs <version> [folder]
 *
 * The server, runner, web app, terminal app and launcher are each packed into the folder
 * (default `dist/npm`). The harness adapters and native computer helper stay dependencies, since they ship their own programs.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const [version, folder = "dist/npm"] = process.argv.slice(2)
if (!version) {
  console.error("Usage: node scripts/local/pack.mjs <version> [folder]")
  process.exit(1)
}
const out = resolve(root, folder)
const dist = join(out, "dist")
rmSync(out, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })

// The terminal app installs on its own, outside the workspace.
if (!existsSync(join(root, "interfaces/cli/node_modules"))) {
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: join(root, "interfaces/cli"), stdio: "inherit" })
}
// Launching reuses an earlier build. A package must hold the current code, so always compile first.
execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" })
const entries = await build(root, true)

// Temporal and Slack avatars are for cluster deployments and bring large native add-ons.
// Local Moyai has no Temporal, so what the server imports from it while loading does nothing. Avatars say they are missing.
const nothing = join(out, "nothing.cjs")
writeFileSync(nothing, `const nothing = new Proxy(function () {}, {
  get: (_, key) => key === "then" ? undefined : nothing,
  apply: () => nothing, construct: () => nothing, getPrototypeOf: () => nothing,
})
module.exports = nothing
`)
const noSharp = join(out, "no-sharp.cjs")
writeFileSync(noSharp, `module.exports = () => { throw new Error("Slack avatars are not available in local Moyai.") }\n`)
const leftOut = { name: "left-out", setup: build => build.onResolve({ filter: /^(sharp$|@temporalio\/)/ }, ({ path }) => ({ path: path === "sharp" ? noSharp : nothing })) }
// The runner also puts this helper on PATH as a command, so it has to stay a file of its own.
const helper = { name: "helper", setup: build => build.onResolve({ filter: /^\.\/oidc-cli\.js$/ }, ({ path }) => ({ path, external: true })) }
const common = {
  bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "error", metafile: true,
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
}
const bundles = await Promise.all([
  bundle({ ...common, entryPoints: [join(root, "packages/server/dist/index.js")], outfile: join(dist, "server.mjs"), plugins: [leftOut], external: ["@1password/sdk", "pg-native"] }),
  // Playwright reads its own files; Open Computer Use ships a native app. Keep both as dependencies.
  bundle({ ...common, entryPoints: [entries.runner], outfile: join(dist, "runner.mjs"), plugins: [helper], external: ["playwright-core", "open-computer-use"] }),
  bundle({ ...common, entryPoints: [join(dirname(entries.runner), "oidc-cli.js")], outfile: join(dist, "oidc-cli.js") }),
  bundle({ ...common, entryPoints: [join(root, "scripts/local/index.mjs")], outfile: join(dist, "moyai.mjs"), external: ["esbuild"], banner: { js: `#!/usr/bin/env node\n${common.banner.js}` } }),
])
rmSync(nothing)
rmSync(noSharp)
chmodSync(join(dist, "moyai.mjs"), 0o755)
cpSync(entries.cli, join(dist, "cli.cjs"))
// An installed release upgrades itself with the script that installed it.
cpSync(join(root, "scripts/install-local.sh"), join(dist, "install-local.sh"))
cpSync(join(root, "packages/web/dist"), join(dist, "web"), { recursive: true })
cpSync(join(root, "LICENSE"), join(out, "LICENSE"))

const manifests = ["runner", "server"].map(name => JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8")))
const pinned = name => manifests.flatMap(({ dependencies, devDependencies }) => [dependencies?.[name], devDependencies?.[name]]).find(Boolean)
const dependencies = Object.fromEntries(["@1password/sdk", "@agentclientprotocol/claude-agent-acp", "@agentclientprotocol/codex-acp", "playwright-core", "open-computer-use"].map(name => [name, pinned(name)]))
// Whatever the bundles still load by name has to be installed with the package, except add-ons their
// libraries try and do without, and esbuild, which only builds a checkout.
const optional = ["pg-native", "bufferutil", "utf-8-validate", "@opentelemetry/exporter-jaeger", "esbuild"]
const missing = bundles.flatMap(({ metafile }) => Object.values(metafile.outputs)).flatMap(output => output.imports)
  .filter(({ path, external }) => external && !path.startsWith(".") && !isBuiltin(path) && !optional.includes(path) && !dependencies[path])
if (missing.length) throw new Error(`Not in the package's dependencies: ${missing.map(({ path }) => path).join(", ")}`)
writeFileSync(join(out, "package.json"), `${JSON.stringify({
  name: "@berriai/moyai",
  version,
  description: "Run Moyai, a coding agent, on your own machine. No Docker, Kubernetes or server needed.",
  license: "MIT",
  homepage: "https://github.com/BerriAI/moyai",
  repository: { type: "git", url: "git+https://github.com/BerriAI/moyai.git" },
  type: "module",
  bin: { moyai: "dist/moyai.mjs" },
  files: ["dist"],
  engines: { node: ">=22.0.0" },
  dependencies,
}, null, 2)}\n`)
writeFileSync(join(out, "README.md"), `# Moyai

Run [Moyai](https://github.com/BerriAI/moyai), a coding agent, on your own machine. No Docker, Kubernetes or separate server.

\`\`\`sh
npx @berriai/moyai
\`\`\`

The first run offers **Claude Code**, **Codex**, **Antigravity**, and **GitHub Copilot**. For each enabled agent, keep its existing CLI sign-in, subscription, or custom endpoint, or use Moyai's shared gateway settings. You can mix these choices across agents, including using a gateway for an already installed agent. A detected CLI is installed; its sign-in and account access are checked when it starts.

A gateway is optional. If you choose Moyai gateway settings for any agent, setup asks once for an AI gateway connection or uses \`ANTHROPIC_API_KEY\` / \`OPENAI_API_KEY\` from your environment. Claude Code and Codex adapters are included for a fresh setup. To keep an existing CLI configuration, install its native command on your \`PATH\` and sign in first. Antigravity (\`agy\`) and GitHub Copilot (\`copilot\`) need separate installation.

Choose the default agent and start chatting in the terminal. Type \`/ui\` to open the same workspace in your browser while the CLI stays open. Answers are saved in \`~/.moyai/settings.json\`. Run \`npx @berriai/moyai --setup\` to change them.

With an SSO gateway in use, Moyai opens its sign-in flow directly. Your first sign-in creates the local workspace owner automatically, with no separate admin setup screen.

On macOS 14 or later, Claude Code and Codex can operate your running apps and existing browser. Open **Computer → Set up computer access**, or run \`npx @berriai/moyai --computer-setup\`, then grant **Open Computer Use** Accessibility and Screen Recording permissions. No browser extension or debugging port is needed. Set \`MOYAI_COMPUTER_ENABLED=false\` before launching to disable computer access.

Needs Node.js 22 or later. The agent runs as you, with your files and network: this is not an isolation boundary. See the [docs](https://github.com/BerriAI/moyai#readme) for details and for the cluster deployment.
`)
console.log(`Packed @berriai/moyai ${version} in ${out}`)
