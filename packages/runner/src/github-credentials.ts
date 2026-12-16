import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scopedTokensKey = "MOYAI_GITHUB_REPO_TOKENS"
const scopedFileKey = "MOYAI_GITHUB_CREDENTIAL_FILE"
const identityKey = "MOYAI_GIT_COMMITTER"

export type GitIdentity = { name: string; email: string }
export type GitHubTurnFiles = { credentials?: string; gitConfig?: string }

export function hasGitHubCredentials(env: Record<string, string>): boolean {
  return Boolean(env[scopedTokensKey] || env.GITHUB_TOKEN || env.GH_TOKEN)
}

export function withoutGitHubCredentials<T extends NodeJS.ProcessEnv>(baseEnv: T): T {
  const env = { ...baseEnv }
  delete env.GITHUB_TOKEN
  delete env.GH_TOKEN
  delete env[scopedTokensKey]
  delete env[scopedFileKey]
  delete env[identityKey]
  return env
}

export function gitIdentity(turnEnv: Record<string, string | undefined>): GitIdentity | undefined {
  const raw = turnEnv[identityKey]
  if (!raw) return
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
  const { name, email } = parsed as Record<string, unknown>
  if (typeof name !== "string" || typeof email !== "string") return
  if (name !== name.trim() || !name || name.length > 255 || /[<>\p{Cc}]/u.test(name)) return
  if (email.length > 320 || !/^[A-Za-z0-9._+\[\]-]+@[A-Za-z0-9.-]+$/.test(email)) return
  return { name, email }
}

function configValue(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`
}

/**
 * Session Git defaults for one grant. Inherited global configuration still applies
 * beneath the grant: the granted identity replaces an identity baked into the image's
 * global configuration, while repository configuration, command-line configuration,
 * and ident environment variables still override the grant. A managed include carries
 * the per-turn identity separately so settings saved in the including file persist.
 */
export function gitIdentityConfig(
  identity: GitIdentity | undefined,
  inheritedEnv: Record<string, string | undefined>,
  managedInclude?: string,
): string {
  const { GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME, HOME } = inheritedEnv
  const inherited = GIT_CONFIG_GLOBAL ? [GIT_CONFIG_GLOBAL] : [
    ...(XDG_CONFIG_HOME ? [join(XDG_CONFIG_HOME, "git", "config")] : HOME ? [join(HOME, ".config", "git", "config")] : []),
    ...(HOME ? [join(HOME, ".gitconfig")] : []),
  ]
  const includes = [...inherited, ...(managedInclude ? [managedInclude] : [])].filter(path => !/[\p{Cc}]/u.test(path))
  const lines = includes.length ? ["[include]", ...includes.map(path => `\tpath = ${configValue(path)}`)] : []
  if (identity) lines.push("[user]", `\tname = ${configValue(identity.name)}`, `\temail = ${configValue(identity.email)}`)
  return lines.join("\n") + "\n"
}

/**
 * Session-stable Git defaults. The file GIT_CONFIG_GLOBAL points at is written once,
 * so `git config --global` writes made by the harness persist across turns; only the
 * managed identity include is rewritten at turn boundaries.
 */
export class SessionGitDefaults {
  private readonly dir = mkdtempSync(join(tmpdir(), "moyai-git-"))
  private readonly gitConfig = join(this.dir, "gitconfig")
  private readonly identityConfig = join(this.dir, "identity.gitconfig")
  private configured = false

  configure(inheritedEnv: Record<string, string | undefined>): string {
    if (!this.configured) {
      this.configured = true
      try {
        writeFileSync(this.identityConfig, gitIdentityConfig(undefined, {}), { mode: 0o600, flag: "wx" })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
      writeFileSync(this.gitConfig, gitIdentityConfig(undefined, inheritedEnv, this.identityConfig), { mode: 0o600 })
    }
    return this.gitConfig
  }

  begin(turnEnv: Record<string, string>): void {
    // Apply the turn's granted identity; each turn replaces the previous one.
    writeFileSync(this.identityConfig, gitIdentityConfig(gitIdentity(turnEnv), {}), { mode: 0o600 })
  }

  end(): void {
    try {
      // Idle sessions keep inherited and session-saved configuration, never the previous grant's identity.
      writeFileSync(this.identityConfig, gitIdentityConfig(undefined, {}), { mode: 0o600 })
    } catch {
      // A closed session has nothing to restore.
    }
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true })
  }
}

// Turn-scoped harness processes die with their turn, so their saved Git settings
// live in per-session defaults owned by the runner process instead.
const turnScopedDefaults = new Map<string, SessionGitDefaults>()

function sessionGitDefaults(sessionKey: string): SessionGitDefaults {
  let defaults = turnScopedDefaults.get(sessionKey)
  if (defaults) {
    turnScopedDefaults.delete(sessionKey)
  } else {
    for (const [oldest, evicted] of turnScopedDefaults) {
      if (turnScopedDefaults.size < 32) break
      evicted.close()
      turnScopedDefaults.delete(oldest)
    }
    defaults = new SessionGitDefaults()
  }
  turnScopedDefaults.set(sessionKey, defaults)
  return defaults
}

function configureCredentialHelper(env: NodeJS.ProcessEnv, command: string, useHttpPath: boolean): void {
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
  env[`GIT_CONFIG_VALUE_${count + 1}`] = command
  env.GIT_CONFIG_COUNT = String(count + 2)
  if (useHttpPath) {
    env[`GIT_CONFIG_KEY_${count + 2}`] = "credential.https://github.com.useHttpPath"
    env[`GIT_CONFIG_VALUE_${count + 2}`] = "true"
    env.GIT_CONFIG_COUNT = String(count + 3)
  }
}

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
  run: (files?: GitHubTurnFiles) => Promise<T>,
  sessionKey?: string,
): Promise<T> {
  const scoped = turnEnv[scopedTokensKey]
  const identity = gitIdentity(turnEnv)
  if (!scoped && !identity) return run()
  if (scoped && scopedGitHubTokens(scoped).length === 0) throw new Error("Invalid GitHub installation credentials")
  const dir = await mkdtemp(join(tmpdir(), "moyai-github-"))
  const defaults = identity && sessionKey !== undefined ? sessionGitDefaults(sessionKey) : undefined
  try {
    const files: GitHubTurnFiles = {}
    if (scoped) {
      files.credentials = join(dir, "credentials.json")
      await writeFile(files.credentials, scoped, { mode: 0o600 })
    }
    if (defaults) {
      files.gitConfig = defaults.configure({ ...process.env, ...turnEnv })
      defaults.begin(turnEnv)
    } else if (identity) {
      files.gitConfig = join(dir, "gitconfig")
      await writeFile(files.gitConfig, gitIdentityConfig(identity, { ...process.env, ...turnEnv }), { mode: 0o600 })
    }
    return await run(files)
  } finally {
    defaults?.end()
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
  files?: GitHubTurnFiles,
): NodeJS.ProcessEnv {
  const env = withoutGitHubCredentials(baseEnv)
  if (files?.gitConfig) env.GIT_CONFIG_GLOBAL = files.gitConfig
  const scoped = turnEnv[scopedTokensKey]
  const token = scoped ? "" : turnEnv.GITHUB_TOKEN || turnEnv.GH_TOKEN
  // A recycled runner must not inherit credentials from its own environment.
  if (!token && !scoped) return env
  const scopedTokens = scopedGitHubTokens(scoped)
  if (scoped && (!files?.credentials || scopedTokens.length === 0)) throw new Error("Invalid GitHub installation credentials")
  if ([token, ...scopedTokens].some(value => typeof value !== "string" || /[\r\n]/.test(value))) {
    throw new Error("Invalid GitHub installation credential")
  }

  if (files?.credentials) env[scopedFileKey] = files.credentials
  const cliToken = token || (scopedTokens.length === 1 ? scopedTokens[0] : undefined)
  if (cliToken) env.GITHUB_TOKEN = env.GH_TOKEN = cliToken
  const helper = scoped ? `!f() { if [ "$1" = get ]; then node -e '
      const input = require("node:fs").readFileSync(0, "utf8");
      const path = input.match(/^path=(.*)$/m)?.[1]?.replace(/[.]git$/i, "").toLowerCase();
      const tokens = JSON.parse(require("node:fs").readFileSync(process.env.MOYAI_GITHUB_CREDENTIAL_FILE, "utf8"));
      if (path && Object.hasOwn(tokens, path) && typeof tokens[path] === "string") {
        process.stdout.write("username=x-access-token\\npassword=" + tokens[path] + "\\n");
      }
    '; fi; }; f` :
    '!f() { if [ "$1" = get ]; then printf "%s\\n" "username=x-access-token" "password=$GITHUB_TOKEN"; fi; }; f'
  configureCredentialHelper(env, helper, Boolean(scoped))
  return env
}

export class GitHubCredentialLease {
  private readonly dir = mkdtempSync(join(tmpdir(), "moyai-github-"))
  private readonly file = join(this.dir, "credentials.json")
  private readonly hosts = join(this.dir, "hosts.yml")
  private readonly defaults = new SessionGitDefaults()

  environment(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = withoutGitHubCredentials(baseEnv)
    env[scopedFileKey] = this.file
    env.GH_CONFIG_DIR = this.dir
    env.GIT_CONFIG_GLOBAL = this.defaults.configure({
      GIT_CONFIG_GLOBAL: baseEnv.GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME: baseEnv.XDG_CONFIG_HOME, HOME: baseEnv.HOME,
    })
    configureCredentialHelper(env, `!f() { if [ "$1" = get ]; then node -e '
      const input = require("node:fs").readFileSync(0, "utf8");
      const path = input.match(/^path=(.*)$/m)?.[1]?.replace(/[.]git$/i, "").toLowerCase();
      const file = process.env.MOYAI_GITHUB_CREDENTIAL_FILE;
      let lease;
      try { lease = JSON.parse(require("node:fs").readFileSync(file, "utf8")); } catch { process.exit(0); }
      const token = lease.token || (path && Object.hasOwn(lease.repositories, path) && lease.repositories[path]);
      if (typeof token === "string" && token) process.stdout.write("username=x-access-token\\npassword=" + token + "\\n");
    '; fi; }; f`, true)
    return env
  }

  begin(turnEnv: Record<string, string>): void {
    this.end()
    const scoped = turnEnv[scopedTokensKey]
    const token = scoped ? "" : turnEnv.GITHUB_TOKEN || turnEnv.GH_TOKEN || ""
    const tokens = scopedGitHubTokens(scoped)
    if (scoped && tokens.length === 0) throw new Error("Invalid GitHub installation credentials")
    if ([token, ...tokens].some(value => /[\r\n]/.test(value))) throw new Error("Invalid GitHub installation credential")
    const repositories = scoped ? JSON.parse(scoped) : {}
    writeFileSync(this.file, JSON.stringify({ token, repositories }), { mode: 0o600, flag: "wx" })
    const cli = token || (tokens.length === 1 ? tokens[0] : undefined)
    if (cli) {
      writeFileSync(this.hosts, JSON.stringify({ "github.com": { user: "x-access-token", oauth_token: cli, git_protocol: "https" } }),
        { mode: 0o600, flag: "wx" })
    }
    // Apply the identity only once the turn's credential grant succeeds.
    this.defaults.begin(turnEnv)
  }

  end(): void {
    rmSync(this.file, { force: true })
    rmSync(this.hosts, { force: true })
    this.defaults.end()
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true })
    this.defaults.close()
  }
}
