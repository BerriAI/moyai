// Installs what local sessions need into this folder: the runner's dependencies, Claude Code, Codex and Node.js.
// Usage: node prepare.mjs [--platform darwin --arch arm64] [--optional]
// With --optional a failure only means the app starts without local sessions.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const root = dirname(fileURLToPath(import.meta.url))
const runner = join(root, "../../runner")
const { values: { platform, arch, optional } } = parseArgs({ options: {
  platform: { type: "string", default: process.platform }, arch: { type: "string", default: process.arch },
  optional: { type: "boolean", default: false },
} })
if (optional) process.on("uncaughtException", error => {
  console.warn(`The app will start without sessions on this computer: ${error.message}`)
  process.exit(0)
})
const adapterPatch = join(runner, "claude-acp-0.118.0.patch"), preparedMcp = join(runner, "src/claude-acp-prepared-mcp.mjs")
const inputs = [join(root, "package-lock.json"), fileURLToPath(import.meta.url), adapterPatch, preparedMcp]
const stamp = createHash("sha256").update([platform, arch, ...inputs.map(path => readFileSync(path, "utf8"))].join("\0")).digest("hex")
const stampFile = join(root, "node_modules", ".moyai-runtime")
if (existsSync(stampFile) && readFileSync(stampFile, "utf8") === stamp) process.exit(0)

const nodePackage = { "darwin-arm64": "node-bin-darwin-arm64", "darwin-x64": "node-darwin-x64", "linux-arm64": "node-linux-arm64", "linux-x64": "node-linux-x64" }[`${platform}-${arch}`]
if (!nodePackage) throw new Error(`Local sessions do not support ${platform} ${arch}.`)

console.log("Installing what sessions on this computer need. This downloads about 400 MB the first time.")
execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", `--os=${platform}`, `--cpu=${arch}`], { cwd: root, stdio: "inherit" })

// The same patch the sandbox image applies.
const adapter = join(root, "node_modules/@agentclientprotocol/claude-agent-acp")
execFileSync("patch", ["-d", adapter, "-p1", "-N", "-F", "0", "-i", adapterPatch], { stdio: "inherit" })
copyFileSync(preparedMcp, join(adapter, "dist/v1/moyai-prepared-mcp.mjs"))

// Only the harnesses go on PATH. The person's own node, claude and codex stay the ones their commands find.
const bin = join(root, "bin")
rmSync(bin, { recursive: true, force: true })
mkdirSync(bin)
const node = `"$here/../node_modules/${nodePackage}/bin/node"`
for (const [name, entry] of Object.entries({
  "claude-code-acp": "claude-agent-acp", "claude-agent-acp": "claude-agent-acp", "codex-acp": "codex-acp",
})) {
  writeFileSync(join(bin, name), `#!/bin/sh\nhere=$(cd "$(dirname "$0")" && pwd)\nexec ${node} "$here/../node_modules/@agentclientprotocol/${entry}/dist/index.js" "$@"\n`)
  chmodSync(join(bin, name), 0o755)
}
writeFileSync(join(bin, "moyai-runner"), `#!/bin/sh\nhere=$(cd "$(dirname "$0")" && pwd)\nexec ${node} "$here/../dist/runner/index.js" "$@"\n`)
chmodSync(join(bin, "moyai-runner"), 0o755)
chmodSync(join(root, "node_modules", nodePackage, "bin/node"), 0o755)

// Codex reads its model list from a file, as in the sandbox image. The list is the same on every platform.
if (platform === process.platform && arch === process.arch) {
  const catalog = execFileSync(process.execPath, [join(root, "node_modules/@openai/codex/bin/codex.js"), "debug", "models", "--bundled"], { maxBuffer: 64 * 1024 * 1024 })
  writeFileSync(join(root, "codex-models.json"), catalog)
} else if (!existsSync(join(root, "codex-models.json"))) throw new Error("Prepare the runtime for this computer first. Codex has to run to list its models.")
writeFileSync(stampFile, stamp)
