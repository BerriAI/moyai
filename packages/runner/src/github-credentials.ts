import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scopedTokensKey = "MOYAI_GITHUB_REPO_TOKENS"
const scopedFileKey = "MOYAI_GITHUB_CREDENTIAL_FILE"

export function scopedGitHubTokens(serialized?: string): string[] {
  if (!serialized) return []
  try {
    const map: unknown = JSON.parse(serialized)
    if (map && typeof map === "object" && !Array.isArray(map)) {
      return [...new Set(Object.values(map).filter((value): value is string => typeof value === "string"))]
    }
  } catch {
    // Do not let parse errors reveal the credential payload.
  }
  return []
}

export async function withGitHubCredentialFile<T>(
  turnEnv: Record<string, string>,
  run: (file?: string) => Promise<T>,
): Promise<T> {
  const scoped = turnEnv[scopedTokensKey]
  if (!scoped) return run()
  if (scopedGitHubTokens(scoped).length === 0) throw new Error("Invalid GitHub installation credentials")
  const dir = await mkdtemp(join(tmpdir(), "moyai-github-"))
  try {
    const file = join(dir, "credentials.json")
    await writeFile(file, scoped, { mode: 0o600 })
    return await run(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Supply GitHub App credentials to this harness process and its children only.
 * Large scoped grants live outside the workspace and are removed after the turn.
 */
export function withGitHubCredentials(
  baseEnv: NodeJS.ProcessEnv,
  turnEnv: Record<string, string>,
  scopedFile?: string,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  const scoped = turnEnv[scopedTokensKey]
  const token = scoped ? "" : turnEnv.GITHUB_TOKEN || turnEnv.GH_TOKEN
  // A recycled runner must not inherit credentials from its own environment.
  delete env.GITHUB_TOKEN
  delete env.GH_TOKEN
  delete env[scopedTokensKey]
  delete env[scopedFileKey]
  if (!token && !scoped) return env
  const scopedTokens = scopedGitHubTokens(scoped)
  if (scoped && (!scopedFile || scopedTokens.length === 0)) throw new Error("Invalid GitHub installation credentials")
  if ([token, ...scopedTokens].some(value => typeof value !== "string" || /[\r\n]/.test(value))) {
    throw new Error("Invalid GitHub installation credential")
  }

  if (scopedFile) env[scopedFileKey] = scopedFile
  const cliToken = token || (scopedTokens.length === 1 ? scopedTokens[0] : undefined)
  if (cliToken) env.GITHUB_TOKEN = env.GH_TOKEN = cliToken
  env.GIT_TERMINAL_PROMPT = "0"

  const count = Number(env.GIT_CONFIG_COUNT || "0")
  if (!Number.isSafeInteger(count) || count < 0 || count > 1000) {
    throw new Error("Invalid runtime Git configuration count")
  }
  // Reset credential helpers for this host so a configured credential-store
  // helper cannot persist the installation token after a successful clone.
  env[`GIT_CONFIG_KEY_${count}`] = "credential.https://github.com.helper"
  env[`GIT_CONFIG_VALUE_${count}`] = ""
  env[`GIT_CONFIG_KEY_${count + 1}`] = "credential.https://github.com.helper"
  env[`GIT_CONFIG_VALUE_${count + 1}`] =
    '!f() { if [ "$1" = get ]; then printf "%s\\n" "username=x-access-token" "password=$GITHUB_TOKEN"; fi; }; f'
  env.GIT_CONFIG_COUNT = String(count + 2)
  if (scoped) {
    env[`GIT_CONFIG_KEY_${count + 2}`] = "credential.https://github.com.useHttpPath"
    env[`GIT_CONFIG_VALUE_${count + 2}`] = "true"
    env[`GIT_CONFIG_VALUE_${count + 1}`] = `!f() { if [ "$1" = get ]; then node -e '
      const input = require("node:fs").readFileSync(0, "utf8");
      const path = input.match(/^path=(.*)$/m)?.[1]?.replace(/[.]git$/i, "").toLowerCase();
      const tokens = JSON.parse(require("node:fs").readFileSync(process.env.MOYAI_GITHUB_CREDENTIAL_FILE, "utf8"));
      if (path && Object.hasOwn(tokens, path) && typeof tokens[path] === "string") {
        process.stdout.write("username=x-access-token\\npassword=" + tokens[path] + "\\n");
      }
    '; fi; }; f`
    env.GIT_CONFIG_COUNT = String(count + 3)
  }
  return env
}
