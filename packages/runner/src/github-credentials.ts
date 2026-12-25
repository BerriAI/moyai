import { execFileSync } from "node:child_process"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { agentDirectoryMode, agentFileMode, agentIsolation } from "./agent-isolation.js"
import { configuredServer } from "./relay.js"
import { reveal, Secret } from "@moyai/shared"
import { listenOnLoopback, LoopbackRelay, newPlaceholder, readRequestBody } from "./loopback-relay.js"

const scopedTokensKey = "MOYAI_GITHUB_REPO_TOKENS"
const scopedFileKey = "MOYAI_GITHUB_CREDENTIAL_FILE"
const socketKey = "MOYAI_GITHUB_CREDENTIAL_SOCKET"
const gitRelayKey = "MOYAI_GIT_READ_RELAY"
const githubApiRelayKey = "MOYAI_GITHUB_API_RELAY"
// The Moyai route behind the relay takes no more than this.
const githubApiBodyBytes = 10 * 1024 * 1024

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
  return Boolean(env[gitRelayKey] || env[githubApiRelayKey] || env[scopedTokensKey] || env.GITHUB_TOKEN || env.GH_TOKEN)
}

export function withoutGitHubCredentials<T extends NodeJS.ProcessEnv>(baseEnv: T): T {
  const env = { ...baseEnv }
  delete env.GITHUB_TOKEN
  delete env.GH_TOKEN
  delete env[gitRelayKey]
  delete env[githubApiRelayKey]
  delete env[scopedTokensKey]
  delete env[scopedFileKey]
  delete env[socketKey]
  delete env[identityKey]
  return env
}

export function gitIdentity(turnEnv: Record<string, string | undefined>): GitIdentity | undefined {
  const raw = turnEnv[identityKey]
  if (!raw) return
  try {
    return validIdentity(JSON.parse(raw))
  } catch {
    return
  }
}

function validIdentity(parsed: unknown): GitIdentity | undefined {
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
  private readonly relay = new LoopbackRelay()

  /** Set when the turn's Git grant needs the loopback relay and it is still starting. */
  pending(turnEnv: Record<string, string>): Promise<void> | undefined {
    return turnEnv[gitRelayKey] && !this.relay.listening ? this.relay.ready : undefined
  }

  ready(): Promise<void> {
    return this.relay.ready
  }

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
    this.relay.release()
    const identity = gitIdentity(turnEnv)
    const relay = turnEnv[gitRelayKey] && JSON.parse(turnEnv[gitRelayKey]) as { baseUrl: string; token: string; hosts?: unknown; identities?: Record<string, unknown> }
    let entries = identity ? gitIdentityConfig(identity) : ""
    if (relay) {
      const url = new URL(relay.baseUrl)
      const hosts = relay.hosts ?? []
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
        || !url.pathname.endsWith("/api/internal/git/") || !/^[\w-]+$/.test(relay.token)
        || !Array.isArray(hosts) || hosts.some(host => typeof host !== "string" || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?$/.test(host) || host === "github.com")) {
        throw new Error("Invalid Git read relay")
      }
      const local = this.relay.bind(url, new Secret(relay.token))
      entries += `[url ${configValue(local.url)}]\n\tinsteadOf = https://github.com/\n`
      // Other providers keep their host in the relay path: https://gitlab.example.com/a/b -> <relay>gitlab.example.com/a/b
      for (const host of hosts as string[]) entries += `[url ${configValue(`${local.url}${host}/`)}]\n\tinsteadOf = https://${host}/\n`
      // Commits in a checkout of another provider use that provider's account, not the GitHub one above.
      for (const [index, host] of (hosts as string[]).entries()) {
        const hostIdentity = validIdentity(relay.identities?.[host])
        if (!hostIdentity) continue
        const path = `${this.identityConfig}-${index}`
        writeFileSync(path, gitIdentityConfig(hostIdentity), { mode: agentFileMode })
        entries += `[includeIf ${configValue(`hasconfig:remote.*.url:https://${host}/**`)}]\n\tpath = ${configValue(path)}\n`
      }
      entries += `[http ${configValue(local.url)}]\n\textraHeader = Authorization: Bearer ${local.placeholder}\n\tfollowRedirects = false\n`
    }
    if (entries) writeFileSync(this.identityConfig, entries, { mode: agentFileMode })
    else this.end()
  }

  end(): void {
    this.relay.release()
    rmSync(this.identityConfig, { force: true })
  }

  close(): void {
    this.relay.close()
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
    await Promise.all([chmod(dir, agentDirectoryMode), defaults?.ready()])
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

function parseGitHubApiRelay(raw: string | undefined): { baseUrl: string; token: Secret } | undefined {
  if (!raw) return
  const parsed = JSON.parse(raw) as { baseUrl?: string; token?: string }
  if (!parsed?.baseUrl || !parsed?.token) throw new Error("Invalid GitHub API relay")
  const url = new URL(parsed.baseUrl)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || !url.pathname.endsWith("/api/internal/github/api/") || !/^[\w-]+$/.test(parsed.token)) {
    throw new Error("Invalid GitHub API relay")
  }
  return { baseUrl: url.href, token: new Secret(parsed.token) }
}

function ghWrapperScript(binDir: string, relayStateFile: string): string {
  return `#!${process.execPath}
const { spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const selfDir = ${JSON.stringify(binDir)};
const stateFile = ${JSON.stringify(relayStateFile)};
const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(p => p && path.resolve(p) !== path.resolve(selfDir));
let realGh = "";
for (const dir of pathEntries) {
  const candidate = path.join(dir, "gh");
  try {
    const st = fs.statSync(candidate);
    if (st.isFile() && (st.mode & 0o111)) { realGh = candidate; break; }
  } catch {}
}
if (!realGh) {
  process.stderr.write("gh binary not found on PATH\\n");
  process.exit(127);
}
const env = { ...process.env, PATH: pathEntries.join(path.delimiter) };
const args = process.argv.slice(2);
let relay = null;
try {
  if (fs.existsSync(stateFile)) relay = JSON.parse(fs.readFileSync(stateFile, "utf8"));
} catch {}
if (relay && relay.host && relay.token && relay.cert) {
  env.GH_HOST = relay.host;
  env.GH_ENTERPRISE_TOKEN = relay.token;
  env.SSL_CERT_FILE = relay.cert;
  let hasRepoFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "-R" || a === "--repo") && args[i + 1]) {
      hasRepoFlag = true;
      if (/^[A-Za-z0-9-]+\\/[A-Za-z0-9._-]+$/.test(args[i + 1])) args[i + 1] = relay.host + "/" + args[i + 1];
    } else if (a.startsWith("--repo=")) {
      hasRepoFlag = true;
      const val = a.slice(7);
      if (/^[A-Za-z0-9-]+\\/[A-Za-z0-9._-]+$/.test(val)) args[i] = "--repo=" + relay.host + "/" + val;
    }
  }
  if (!hasRepoFlag && !env.GH_REPO && args[0] !== "api" && args[0] !== "auth" && args[0] !== "search") {
    try {
      const origin = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const m = /(?:github\\.com[/:]|\\/api\\/internal\\/git\\/|^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/)([A-Za-z0-9-]+)\\/([A-Za-z0-9._-]+?)(?:\\.git)?$/.exec(origin);
      if (m) env.GH_REPO = relay.host + "/" + m[1] + "/" + m[2];
    } catch {}
  } else if (env.GH_REPO && /^[A-Za-z0-9-]+\\/[A-Za-z0-9._-]+$/.test(env.GH_REPO)) {
    env.GH_REPO = relay.host + "/" + env.GH_REPO;
  }
}
const result = spawnSync(realGh, args, { env, stdio: "inherit" });
if (result.error) { process.stderr.write(result.error.message + "\\n"); process.exit(1); }
process.exit(result.status ?? 1);
`
}

export class GitHubCredentialLease {
  private readonly dir = mkdtempSync(join(tmpdir(), "moyai-github-"))
  private readonly binDir = join(this.dir, "bin")
  private readonly file = join(this.dir, "credentials.json")
  private readonly hosts = join(this.dir, "hosts.yml")
  private readonly socket = join(this.dir, "git.sock")
  private readonly apiRelayState = join(this.dir, "gh-relay.json")
  private readonly apiRelayKey = join(this.dir, "gh-relay.key")
  private readonly apiRelayCert = join(this.dir, "gh-relay.crt")
  private server?: Server
  private apiRelayServer?: HttpsServer
  private readonly config = join(this.dir, "config.yml")
  private readonly defaults: SessionGitDefaults

  constructor(workspaceRoot: string) {
    chmodSync(this.dir, agentDirectoryMode)
    mkdirSync(this.binDir, { mode: agentDirectoryMode })
    writeFileSync(join(this.binDir, "gh"), ghWrapperScript(this.binDir, this.apiRelayState), { mode: 0o755 })
    this.defaults = new SessionGitDefaults(workspaceRoot)
  }

  environment(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = withoutGitHubCredentials(baseEnv)
    env[scopedFileKey] = this.file
    env[socketKey] = this.socket
    env.GH_CONFIG_DIR = this.dir
    env.PATH = env.PATH ? `${this.binDir}:${env.PATH}` : this.binDir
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

  private startApiRelay(relay: { baseUrl: string; token: Secret }): Promise<void> {
    const placeholder = newPlaceholder()
    const serverRoot = configuredServer()
    if (!serverRoot) return Promise.resolve()
    const baseHref = `${serverRoot}/api/internal/github/api/`
    if (!lstatSync(this.apiRelayCert, { throwIfNoEntry: false })) {
      execFileSync("openssl", [
        "req", "-x509", "-newkey", "rsa:2048", "-keyout", this.apiRelayKey, "-out", this.apiRelayCert,
        "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      ], { stdio: "ignore", timeout: 10_000 })
      chmodSync(this.apiRelayKey, 0o600)
      chmodSync(this.apiRelayCert, agentFileMode)
    }
    const server = createHttpsServer({
      key: readFileSync(this.apiRelayKey),
      cert: readFileSync(this.apiRelayCert),
    }, async (req, res) => {
      try {
        const rawUrl = req.url || "/"
        if (req.headers.authorization?.split(" ")[1] !== placeholder) {
          res.writeHead(401, { "content-type": "application/json" })
          res.end(JSON.stringify({ message: "Bad credentials" }))
          return
        }
        if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.includes("\\")) {
          res.writeHead(400, { "content-type": "application/json" })
          res.end(JSON.stringify({ message: "Invalid GitHub API relay path" }))
          return
        }
        const incoming = new URL(rawUrl, "http://127.0.0.1")
        const rawSegments = incoming.pathname.split("/").filter(Boolean)
        if (rawSegments.some(segment => segment === "." || segment === ".." || segment.includes("%2e") || segment.includes("%2E") || segment.includes("%2f") || segment.includes("%2F"))) {
          res.writeHead(400, { "content-type": "application/json" })
          res.end(JSON.stringify({ message: "Invalid GitHub API relay path" }))
          return
        }
        const safePath = `/${rawSegments.map(segment => encodeURIComponent(decodeURIComponent(segment))).join("/")}${incoming.search}`
        const body = await readRequestBody(req, githubApiBodyBytes)
        if (!body) {
          res.writeHead(413, { "content-type": "application/json", connection: "close" })
          res.end(JSON.stringify({ message: "Request body is too large" }))
          return
        }
        const headers: Record<string, string> = {
          authorization: `Bearer ${reveal(relay.token)}`,
          "x-moyai-github-path": safePath,
        }
        for (const key of ["accept", "content-type", "if-none-match", "if-modified-since", "x-github-api-version"]) {
          const val = req.headers[key]
          if (typeof val === "string") headers[key] = val
        }
        const upstream = await fetch(baseHref, {
          method: req.method || "GET",
          headers,
          body: req.method !== "GET" && req.method !== "HEAD" && body.length ? new Uint8Array(body) : undefined,
          signal: AbortSignal.timeout(60_000), redirect: "error",
        })
        const outHeaders: Record<string, string> = { "cache-control": "no-store" }
        for (const key of ["content-type", "link", "etag", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-used", "x-oauth-scopes"]) {
          const val = upstream.headers.get(key)
          if (val) outHeaders[key] = val
        }
        res.writeHead(upstream.status, outHeaders)
        const buf = Buffer.from(await upstream.arrayBuffer())
        res.end(buf)
      } catch {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" })
        res.end(JSON.stringify({ message: "GitHub API relay bridge error" }))
      }
    })
    this.apiRelayServer = server
    return listenOnLoopback(server).then(port => {
      writeFileSync(this.apiRelayState, JSON.stringify({
        host: `127.0.0.1:${port}`,
        token: placeholder,
        cert: this.apiRelayCert,
      }), { mode: agentFileMode })
    })
  }

  begin(turnEnv: Record<string, string>, refresh?: GitHubCredentialRefresh): void | Promise<void> {
    const pending = this.defaults.pending(turnEnv)
    return pending ? pending.then(() => this.start(turnEnv, refresh)) : this.start(turnEnv, refresh)
  }

  private start(turnEnv: Record<string, string>, refresh?: GitHubCredentialRefresh): void | Promise<void> {
    this.end()
    const apiRelay = parseGitHubApiRelay(turnEnv[githubApiRelayKey])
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
      const listenSocket = new Promise<void>((resolve, reject) => {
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
      return apiRelay ? Promise.all([listenSocket, this.startApiRelay(apiRelay)]).then(() => {}) : listenSocket
    }
    writeFileSync(this.file, JSON.stringify({ token, repositories }), { mode: agentFileMode, flag: "wx" })
    // Apply the identity only once the turn's credential grant succeeds.
    this.defaults.begin(turnEnv)
    if (apiRelay) return this.startApiRelay(apiRelay)
  }

  end(): void {
    const server = this.server
    this.server = undefined
    server?.close()
    server?.closeAllConnections()
    const apiRelayServer = this.apiRelayServer
    this.apiRelayServer = undefined
    apiRelayServer?.close()
    apiRelayServer?.closeAllConnections()
    rmSync(this.apiRelayState, { force: true })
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
