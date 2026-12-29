import { createRequire } from "node:module"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js"

/** Microsoft's Playwright Extension, which gives a client only the tabs the person picks. */
const EXTENSION = "mmlmfjhmonkocbjadbfplnigmagldckm"
/** How long the person has to pick tabs. It has to be shorter than a tool call may take. */
const CONNECT_MS = 100_000
const chromeData: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Library/Application Support/Google/Chrome", linux: ".config/google-chrome",
}

export const NEEDS_EXTENSION = `Chrome on this computer does not have the Playwright Extension, which lets the person choose the tabs you may use. Ask them to add it from https://chromewebstore.google.com/detail/playwright-extension/${EXTENSION} and to tell you when it is done.`

const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, "utf8")) } catch { return undefined } }

/** The Chrome profile that has the extension, and of several the one the person used last. */
export function chromeProfile(home = process.env.HOME ?? ""): string | undefined {
  const data = join(home, chromeData[process.platform] ?? "none")
  if (!existsSync(data)) return
  const used = readJson(join(data, "Local State"))?.profile?.info_cache ?? {}
  return readdirSync(data).filter(name => /^(Default|Profile \d+)$/.test(name)
    && (existsSync(join(data, name, "Extensions", EXTENSION))
      // An extension loaded from a folder is only listed here.
      || ["Preferences", "Secure Preferences"].some(file => readJson(join(data, name, file))?.extensions?.settings?.[EXTENSION])))
    .sort((a, b) => (used[b]?.active_time ?? 0) - (used[a]?.active_time ?? 0))[0]
}

/** Playwright's own MCP server, connected to the person's running Chrome. */
export function chromeServer(project: string, output: string, profile: string): StdioServerParameters {
  // Chrome inherits this environment when it was not running yet.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("MOYAI_"))) as Record<string, string>
  return {
    command: process.execPath, cwd: project, env, stderr: "ignore",
    args: [
      join(dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), "cli.js"), "mcp",
      "--extension", "--profile-dir-name", profile, "--session-name", "Moyai", "--cdp-timeout", String(CONNECT_MS),
      // It keeps the person's own window in front while it works.
      "--background",
      // Pages and screenshots it saves on its own stay out of the person's project.
      "--output-dir", output, "--file-paths", "absolute",
    ],
  }
}
