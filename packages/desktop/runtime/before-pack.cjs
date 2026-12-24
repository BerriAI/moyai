// electron-builder packs each Mac architecture from one checkout, so fetch the matching binaries before each.
const { execFileSync } = require("node:child_process")
const { join } = require("node:path")

exports.default = ({ electronPlatformName, arch }) => {
  const name = { 1: "x64", 3: "arm64" }[arch]
  if (!name) throw new Error(`Unsupported architecture ${arch}`)
  const prepare = join(__dirname, "prepare.mjs")
  // Codex has to run once on this computer to list its models.
  execFileSync(process.execPath, [prepare], { stdio: "inherit" })
  execFileSync(process.execPath, [prepare, "--platform", electronPlatformName, "--arch", name], { stdio: "inherit" })
}
