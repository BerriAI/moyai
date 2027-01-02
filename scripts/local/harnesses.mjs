import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join, resolve, sep } from "node:path"

export const LOCAL_HARNESSES = [
  { id: "claude-code", name: "Claude Code", command: "claude", bundled: true },
  { id: "codex", name: "Codex", command: "codex", bundled: true },
  { id: "antigravity", name: "Antigravity", command: "agy", install: "antigravity.google/docs/cli" },
  { id: "copilot", name: "GitHub Copilot", command: "copilot", install: "github.com/github/copilot-cli" },
]

/** Native commands only: an adapter or Moyai dependency is not a verified user installation. */
export function detectLocalHarnesses(env = process.env, home = join(homedir(), ".moyai")) {
  const ownedBin = resolve(home, "bin")
  let actualOwnedBin = ownedBin
  try { actualOwnedBin = realpathSync(ownedBin) } catch { /* First run: no shims yet. */ }
  const paths = (env.PATH ?? "").split(delimiter).filter(Boolean)
  return Object.fromEntries(LOCAL_HARNESSES.map(agent => {
    let found
    for (const directory of paths) {
      const base = resolve(directory)
      if (base === ownedBin || base.includes(`${sep}node_modules${sep}.bin`)) continue
      for (const suffix of process.platform === "win32" ? [".exe", ".cmd", ""] : [""]) {
        const candidate = join(base, agent.command + suffix)
        try {
          accessSync(candidate, constants.X_OK)
          const actual = realpathSync(candidate)
          if (actual.startsWith(actualOwnedBin + sep) || !statSync(actual).isFile()) continue
          found = candidate
          break
        } catch { /* Not installed here. */ }
      }
      if (found) break
    }
    return [agent.id, found]
  }))
}
