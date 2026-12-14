/**
 * Supply GitHub App credentials to this harness process and its children only.
 * Git reads the token from the environment, never from a remote URL or file.
 */
export function withGitHubCredentials(
  baseEnv: NodeJS.ProcessEnv,
  turnEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  const token = turnEnv.GITHUB_TOKEN || turnEnv.GH_TOKEN
  // A recycled runner must not inherit credentials from its own environment.
  delete env.GITHUB_TOKEN
  delete env.GH_TOKEN
  if (!token) return env
  if (/[\r\n]/.test(token)) throw new Error("Invalid GitHub installation credential")

  env.GITHUB_TOKEN = token
  env.GH_TOKEN = token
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
  return env
}
