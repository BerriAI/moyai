import { execFile } from "node:child_process"
import { userInfo } from "node:os"
import { promisify } from "node:util"

const run = promisify(execFile)
// Point a harness at another provider and it would skip Moyai's gateway. The runner sets its own.
const PROVIDER = /^(?:ANTHROPIC_|CLAUDE_CODE_USE_|OPENAI_|CODEX_)/
const MARK = "__MOYAI_ENV__"

let cached: Promise<NodeJS.ProcessEnv> | undefined

/** The environment a terminal would have. An app opened from the Dock starts with almost none of it. */
export function shellEnvironment(): Promise<NodeJS.ProcessEnv> {
  return cached ??= read().then(env => {
    // Try again next time. A slow shell should not leave every later session without its PATH.
    if (!env) cached = undefined
    return Object.fromEntries(Object.entries(env ?? process.env)
      .filter(([name]) => !PROVIDER.test(name) && !name.startsWith("ELECTRON_") && !name.startsWith("MOYAI_")))
  })
}

async function read(): Promise<NodeJS.ProcessEnv | undefined> {
  const shell = process.env.SHELL || userInfo().shell || "/bin/sh"
  try {
    const { stdout } = await run(shell, ["-ilc", `printf %s ${MARK}; env -0; printf %s ${MARK}`], {
      timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, DISABLE_AUTO_UPDATE: "true" },
    })
    const body = stdout.split(MARK)[1] ?? ""
    const entries = body.split("\0").flatMap(line => { const at = line.indexOf("="); return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [] })
    if (entries.length) return { ...process.env, ...Object.fromEntries(entries) as NodeJS.ProcessEnv }
  } catch (error) {
    console.warn("Could not read the login shell's environment:", error instanceof Error ? error.message : error)
  }
}
