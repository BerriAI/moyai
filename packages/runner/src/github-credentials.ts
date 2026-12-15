/**
 * Supply GitHub App credentials to this harness process and its children only.
 * Git reads the token from the environment, never from a remote URL or file.
 */
export function withGitHubCredentials(
  baseEnv: NodeJS.ProcessEnv,
  turnEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  const scoped = turnEnv.MOYAI_GITHUB_REPO_TOKENS
  const token = scoped ? "" : turnEnv.GITHUB_TOKEN || turnEnv.GH_TOKEN
  // A recycled runner must not inherit credentials from its own environment.
  delete env.GITHUB_TOKEN
  delete env.GH_TOKEN
  delete env.MOYAI_GITHUB_REPO_TOKENS
  if (!token && !scoped) return env
  const scopedTokens = scoped ? [...new Set(Object.values(JSON.parse(scoped) as Record<string, string>))] : []
  if ([token, ...scopedTokens].some(value => typeof value !== "string" || /[\r\n]/.test(value))) {
    throw new Error("Invalid GitHub installation credential")
  }

  if (scoped) env.MOYAI_GITHUB_REPO_TOKENS = scoped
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
      const tokens = JSON.parse(process.env.MOYAI_GITHUB_REPO_TOKENS);
      if (path && Object.hasOwn(tokens, path)) {
        process.stdout.write("username=x-access-token\\npassword=" + tokens[path] + "\\n");
      }
    '; fi; }; f`
    env.GIT_CONFIG_COUNT = String(count + 3)
  }
  return env
}
