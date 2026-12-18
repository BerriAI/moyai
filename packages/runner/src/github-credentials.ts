import { execFileSync } from "node:child_process"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { agentDirectoryMode, agentFileMode, agentIsolation } from "./agent-isolation.js"

const scopedTokensKey = "MOYAI_GITHUB_REPO_TOKENS"
const scopedFileKey = "MOYAI_GITHUB_CREDENTIAL_FILE"
const socketKey = "MOYAI_GITHUB_CREDENTIAL_SOCKET"
const gitRelayKey = "MOYAI_GIT_READ_RELAY"

interface InstallationCredential {
  token: string
  expiresAt: number
}

interface GitHubCredentialRefresh {
  expiresAt: number
  repositories?: readonly string[]
  refresh: (repository: string) => Promise<InstallationCredential | null>
  now?: () => number
}

const usable = (credential: InstallationCredential, now: number) =>
  Boolean(credential.token) && !/[\r\n]/.test(credential.token) && credential.expiresAt > now + 30_000
const identityKey = "MOYAI_GIT_COMMITTER"
const workspaceGitConfig = ".moyai-gitconfig"

function excludeWorkspaceGitConfig(workspaceRoot: string): void {
  if (agentIsolation || !lstatSync(join(workspaceRoot, ".git"), { throwIfNoEntry: false })) return
  let exclude: string
  try {
    exclude = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
      cwd: workspaceRoot,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).replace(/\n$/, "")
  } catch {
    // A .git entry Git itself cannot resolve (e.g. an empty .git directory) is
    // not a checkout to exclude from; leave the metadata as-is and skip.
    return
  }
  const pattern = `/${workspaceGitConfig}`
  mkdirSync(dirname(exclude), { recursive: true })
  const current = readFileSync(exclude, { encoding: "utf8", flag: "a+" })
  if (current.split(/\r?\n/).includes(pattern)) return
  appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`)
}

export type GitIdentity = { name: string; email: string }
export type GitHubTurnFiles = { credentials?: string; gitConfig?: string; gitDefaults?: SessionGitDefaults }

export function hasGitHubCredentials(env: Record<string, string>): boolean {
  return Boolean(env[gitRelayKey] || env[scopedTokensKey] || env.GITHUB_TOKEN || env.GH_TOKEN)
}

export function withoutGitHubCredentials<T extends NodeJS.ProcessEnv>(baseEnv: T): T {
  const env = { ...baseEnv }
  delete env.GITHUB_TOKEN
  delete env.GH_TOKEN
  delete env[gitRelayKey]
  delete env[scopedTokensKey]
  delete env[scopedFileKey]
  delete env[socketKey]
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

function inheritedGitConfig(inheritedEnv: NodeJS.ProcessEnv): string {
  const { GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME, HOME } = inheritedEnv
  const inherited = GIT_CONFIG_GLOBAL ? [GIT_CONFIG_GLOBAL] : [
    ...(XDG_CONFIG_HOME ? [join(XDG_CONFIG_HOME, "git", "config")] : HOME ? [join(HOME, ".config", "git", "config")] : []),
    ...(HOME ? [join(HOME, ".gitconfig")] : []),
  ]
  const includes = inherited.filter(path => !/[\p{Cc}]/u.test(path))
  const lines = includes.length ? ["[include]", ...includes.map(path => `\tpath = ${configValue(path)}`)] : []
  return lines.join("\n") + "\n"
}

function gitIdentityConfig(identity: GitIdentity): string {
  return ["user", "author", "committer"].map(section =>
    `[${section}]\n\tname = ${configValue(identity.name)}\n\temail = ${configValue(identity.email)}\n`).join("")
}

/**
 * The grant is included at command scope; the workspace-global file stays
 * writable and is the only file checkpointed.
 */
class SessionGitDefaults {
  private readonly dir = mkdtempSync(join(tmpdir(), "moyai-git-"))
  private readonly defaultsConfig = join(this.dir, "gitconfig")
  private readonly identityConfig = join(this.dir, "identity")

  constructor(private readonly workspaceRoot: string) {
    chmodSync(this.dir, agentDirectoryMode)
  }

  environment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    excludeWorkspaceGitConfig(this.workspaceRoot)
    const noSystem = env.GIT_CONFIG_NOSYSTEM
    const system = noSystem && !/^(?:false|no|off|0)$/i.test(noSystem) ? undefined : env.GIT_CONFIG_SYSTEM || "/etc/gitconfig"
    const inheritedConfig = (system && !/[\p{Cc}]/u.test(system) ? `[include]\n\tpath = ${configValue(system)}\n` : "") +
      (agentIsolation ? "" : inheritedGitConfig(env))
    writeFileSync(this.defaultsConfig, inheritedConfig, { mode: agentFileMode })
    this.end()
    delete env.GIT_CONFIG_NOSYSTEM
    env.GIT_CONFIG_SYSTEM = this.defaultsConfig
    env.GIT_CONFIG_GLOBAL = agentIsolation ? "/home/moyai-agent/.gitconfig" : join(this.workspaceRoot, workspaceGitConfig)
    appendGitConfig(env, [["include.path", this.identityConfig]])
    return env
  }

  begin(turnEnv: Record<string, string>): void {
    excludeWorkspaceGitConfig(this.workspaceRoot)
    const identity = gitIdentity(turnEnv)
    const relay = turnEnv[gitRelayKey] && JSON.parse(turnEnv[gitRelayKey]) as { baseUrl: string; token: string }
    let entries = identity ? gitIdentityConfig(identity) : ""
    if (relay) {
      const url = new URL(relay.baseUrl)
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
        || !url.pathname.endsWith("/api/internal/git/") || !/^[\w-]+$/.test(relay.token)) throw new Error("Invalid Git read relay")
      entries += `[url ${configValue(url.href)}]\n\tinsteadOf = https://github.com/\n`
        + `[http ${configValue(url.href)}]\n\textraHeader = Authorization: Bearer ${relay.token}\n\tfollowRedirects = false\n`
    }
    if (entries) writeFileSync(this.identityConfig, entries, { mode: agentFileMode })
    else this.end()
  }

  end(): void {
    rmSync(this.identityConfig, { force: true })
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true })
  }
}

function appendGitConfig(env: NodeJS.ProcessEnv, entries: Array<[string, string]>): void {
  const count = Number(env.GIT_CONFIG_COUNT || "0")
  if (!Number.isSafeInteger(count) || count < 0 || count > 1000) {
    throw new Error("Invalid runtime Git configuration count")
  }
  for (const [i, [key, value]] of entries.entries()) {
    env[`GIT_CONFIG_KEY_${count + i}`] = key
    env[`GIT_CONFIG_VALUE_${count + i}`] = value
  }
  env.GIT_CONFIG_COUNT = String(count + entries.length)
}

function configureCredentialHelper(env: NodeJS.ProcessEnv, command: string, useHttpPath: boolean): void {
  env.GIT_TERMINAL_PROMPT = "0"
  // Reset credential helpers for this host so a configured credential-store
  // helper cannot persist the installation token after a successful clone.
  const entries: Array<[string, string]> = [
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", command],
  ]
  if (useHttpPath) {
    entries.push(["credential.https://github.com.useHttpPath", "true"])
  }
  appendGitConfig(env, entries)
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
  workspaceRoot?: string,
): Promise<T> {
  const scoped = turnEnv[scopedTokensKey]
  const identity = gitIdentity(turnEnv)
  if (!scoped && !identity && workspaceRoot === undefined) return run()
  if (scoped && scopedGitHubTokens(scoped).length === 0) throw new Error("Invalid GitHub installation credentials")
  const dir = await mkdtemp(join(tmpdir(), "moyai-github-"))
  const defaults = workspaceRoot !== undefined ? new SessionGitDefaults(workspaceRoot) : undefined
  try {
    await chmod(dir, agentDirectoryMode)
    const files: GitHubTurnFiles = {}
    if (scoped) {
      files.credentials = join(dir, "credentials.json")
      await writeFile(files.credentials, scoped, { mode: agentFileMode })
    }
    if (defaults) {
      files.gitDefaults = defaults
    } else if (identity) {
      files.gitConfig = join(dir, "gitconfig")
      await writeFile(files.gitConfig, gitIdentityConfig(identity), { mode: agentFileMode })
    }
    return await run(files)
  } finally {
    defaults?.close()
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
  if (files?.gitConfig) appendGitConfig(env, [["include.path", files.gitConfig]])
  if (files?.gitDefaults) {
    files.gitDefaults.environment(env)
    files.gitDefaults.begin(turnEnv)
  }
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
  private readonly socket = join(this.dir, "git.sock")
  private server?: Server
  private readonly config = join(this.dir, "config.yml")
  private readonly defaults: SessionGitDefaults

  constructor(workspaceRoot: string) {
    chmodSync(this.dir, agentDirectoryMode)
    this.defaults = new SessionGitDefaults(workspaceRoot)
  }

  environment(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = withoutGitHubCredentials(baseEnv)
    env[scopedFileKey] = this.file
    env[socketKey] = this.socket
    env.GH_CONFIG_DIR = this.dir
    this.defaults.environment(env)
    configureCredentialHelper(env, `!f() { if [ "$1" = get ]; then node -e '
      const input = require("node:fs").readFileSync(0, "utf8");
      const path = input.match(/^path=(.*)$/m)?.[1]?.replace(/[.]git$/i, "").toLowerCase();
      const file = process.env.MOYAI_GITHUB_CREDENTIAL_FILE;
      const fs = require("node:fs");
      const socketPath = process.env.MOYAI_GITHUB_CREDENTIAL_SOCKET;
      const output = token => {
        if (typeof token === "string" && token && !/[\\r\\n]/.test(token)) {
          process.stdout.write("username=x-access-token\\npassword=" + token + "\\n");
        }
      };
      if (fs.existsSync(socketPath)) {
        if (!path) process.exit(0);
        const req = require("node:http").get({ socketPath, path: "/" + encodeURIComponent(path) }, res => {
          if (res.statusCode !== 200) { res.resume(); return; }
          let token = "";
          res.setEncoding("utf8");
          res.on("data", value => { token += value; });
          res.on("end", () => output(token));
        });
        req.setTimeout(35000, () => req.destroy());
        req.on("error", () => {});
      } else {
        let lease;
        try { lease = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(0); }
        output(lease.token || (path && Object.hasOwn(lease.repositories, path) && lease.repositories[path]));
      }
    '; fi; }; f`, true)
    return env
  }

  begin(turnEnv: Record<string, string>, refresh?: GitHubCredentialRefresh): void | Promise<void> {
    this.end()
    const scoped = turnEnv[scopedTokensKey]
    const token = scoped ? "" : turnEnv.GITHUB_TOKEN || turnEnv.GH_TOKEN || ""
    const tokens = scopedGitHubTokens(scoped)
    if (scoped && tokens.length === 0) throw new Error("Invalid GitHub installation credentials")
    if ([token, ...tokens].some(value => /[\r\n]/.test(value))) throw new Error("Invalid GitHub installation credential")
    const repositories = scoped ? JSON.parse(scoped) : {}
    const cli = token || (tokens.length === 1 ? tokens[0] : undefined)
    if (cli) {
      const user = "x-access-token"
      // Mark the config as migrated so gh doesn't try to resolve the installation token as a user.
      writeFileSync(this.config, "version: 1\n", { mode: agentFileMode, flag: "wx" })
      writeFileSync(this.hosts, JSON.stringify({
        "github.com": { user, oauth_token: cli, git_protocol: "https", users: { [user]: { oauth_token: cli } } },
      }),
        { mode: agentFileMode, flag: "wx" })
    }
    if (refresh) {
      const now = refresh.now ?? Date.now
      const initial = scoped ? Object.entries(repositories) as Array<[string, string]>
        : (refresh.repositories ?? []).map(repo => [repo, token] as const)
      const credentials = new Map(initial.map(([repo, token]) => [repo, { token, expiresAt: refresh.expiresAt }]))
      const pending = new Map<string, Promise<InstallationCredential | null>>()
      const server = createServer(async (req, res) => {
        try {
          const repo = decodeURIComponent(req.url?.slice(1) ?? "")
          const current = credentials.get(repo)
          if (req.method !== "GET" || this.server !== server || !current) return res.writeHead(403).end()
          let credential: InstallationCredential | null = current
          if (!usable(current, now())) {
            let request = pending.get(repo)
            if (!request) {
              request = refresh.refresh(repo).finally(() => pending.delete(repo))
              pending.set(repo, request)
            }
            credential = await request
          }
          if (this.server !== server || !credential || !usable(credential, now())) return res.writeHead(403).end()
          credentials.set(repo, credential)
          return res.writeHead(200, { "cache-control": "no-store" }).end(credential.token)
        } catch {
          return res.writeHead(403).end()
        }
      })
      this.server = server
      this.defaults.begin(turnEnv)
      return new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(this.socket, () => {
          server.removeListener("error", reject)
          try {
            if (agentIsolation) chmodSync(this.socket, 0o660)
            resolve()
          } catch (error) {
            reject(error)
          }
        })
      })
    }
    writeFileSync(this.file, JSON.stringify({ token, repositories }), { mode: agentFileMode, flag: "wx" })
    // Apply the identity only once the turn's credential grant succeeds.
    this.defaults.begin(turnEnv)
  }

  end(): void {
    const server = this.server
    this.server = undefined
    server?.close()
    server?.closeAllConnections()
    rmSync(this.file, { force: true })
    rmSync(this.hosts, { force: true })
    rmSync(this.config, { force: true })
    this.defaults.end()
  }

  close(): void {
    this.end()
    rmSync(this.dir, { recursive: true, force: true })
    this.defaults.close()
  }
}
