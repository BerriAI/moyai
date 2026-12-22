import { createHash, randomUUID } from "node:crypto"
import { canUseSessionGit, type OpenSessionPullRequest, type Run, type Session } from "@moyai/shared"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { GitHubAccess, GitHubWriteMode, RepositoryWorkspaceContext } from "../github.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import type { SecretBox } from "../workspace/messages.js"
import type { GitLabProvider } from "../git-providers/gitlab.js"
import { relayGraphql } from "./github-graphql.js"
import { activeCredentialGrant, humanRunPrincipal, inheritedTaskScope, type CredentialGrant } from "./grants.js"

const receivePackProbe = Buffer.from("0000")

function parseRepository(repository: string) {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(repository)
  if (!match || match[0] !== repository || match[2] === "." || match[2]!.includes("..")) return
  return { owner: match[1]!, name: match[2]!, key: repository.toLowerCase() }
}

/**
 * A repository key the git relay accepts: GitHub "owner/name", or a GitLab
 * "host/group/.../project" on the configured GitLab host.
 */
function parseGitRepository(repository: string, gitlab?: GitLabProvider) {
  const github = parseRepository(repository)
  if (github) return { ...github, relayPath: `${github.owner}/${github.name}`, gitlab: undefined }
  const slash = repository.indexOf("/")
  if (!gitlab || slash <= 0 || !gitlab.handlesHost(repository.slice(0, slash))) return
  const path = repository.slice(slash + 1)
  const parts = path.split("/")
  if (parts.length < 2 || parts.length > 21 || parts.some(part => !/^[\w.-]+$/.test(part) || part === "." || part === "..")) return
  return { key: repository.toLowerCase(), relayPath: repository, gitlab: gitlab.parseRepo(path) }
}

export function pullRequestApprovalId(text: string) {
  return /^approve pr ([a-f0-9]{64})$/.exec(text.trim())?.[1]
}

export class GitHubCredentials {
  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly github: GitHubAccess,
    private readonly box: SecretBox, private readonly gitBox: SecretBox, private readonly gitlab?: GitLabProvider) {}

  async context(run: Run): Promise<RepositoryWorkspaceContext> {
    const userId = humanRunPrincipal(run)
    if (userId && !await inheritedTaskScope(this.store, run)) {
      const [github, gitlab] = await Promise.all([
        this.github.workspaceContext(userId).then(context => ({ context }), (error: unknown) => ({ error })),
        this.gitlab?.workspaceContext(userId),
      ])
      if (!gitlab?.catalog.repositories.length) {
        if ("error" in github) throw github.error
        return github.context
      }
      // A GitLab-only user still gets a workspace when GitHub is unavailable to them.
      return mergeGitLabContext("context" in github ? github.context : {
        promptPrefix: "", workspaceFiles: { ".moyai/repositories.json": '{"organization":null,"repositories":[]}\n' }, env: {},
      }, gitlab)
    }
    return { promptPrefix: "", workspaceFiles: { ".moyai/repositories.json": '{"organization":null,"repositories":[]}\n' }, env: {} }
  }

  workspaceEnv(session: Session, run: Run, context: RepositoryWorkspaceContext) {
    const relay = this.gitRelay(session, run, context.repositories ?? [])
    const apiRelay = this.apiRelay(session, run, context.repositories ?? [])
    const committer = context.env.MOYAI_GIT_COMMITTER
    return {
      env: {
        ...(committer ? { MOYAI_GIT_COMMITTER: committer } : {}),
        ...(relay ? { MOYAI_GIT_READ_RELAY: JSON.stringify(relay) } : {}),
        ...(apiRelay ? { MOYAI_GITHUB_API_RELAY: JSON.stringify(apiRelay) } : {}),
      },
      redactions: [
        ...(relay ? [relay.token] : []),
        ...(apiRelay ? [apiRelay.token] : []),
      ],
    }
  }

  openPullRequest(run: Run, input: OpenSessionPullRequest, push: () => Promise<void>, assertActive: () => Promise<void>,
    mode: GitHubWriteMode = "user-or-app") {
    const userId = humanRunPrincipal(run)
    if (!userId) throw new Error("Pull requests require a linked user.")
    const gitlab = parseGitRepository(input.repository, this.gitlab)?.gitlab
    if (gitlab) return this.gitlab!.changes.open(userId, input, () => push(), assertActive, mode)
    return this.github.openSessionPullRequest(userId, input, () => push(), assertActive, mode)
  }

  apiRelay(session: Session, run: Run, repositories: string[]) {
    const userId = humanRunPrincipal(run)
    if (!userId || !session.sandboxId) return
    const allowed = [...new Set(repositories.flatMap(repository => parseRepository(repository)?.key ?? []))]
    if (!allowed.length) return
    const grant: CredentialGrant & { repositories: string[] } = {
      runId: run.id, sessionId: session.id, userId, sandboxId: session.sandboxId,
      writerEpoch: session.writerEpoch, expires: Date.now() + RUN_CREDENTIAL_TTL_MS, repositories: allowed,
    }
    return {
      baseUrl: new URL("/api/internal/github/api/", this.config.internalUrl || this.config.publicUrl).toString(),
      token: this.gitBox.seal("github-api", grant),
    }
  }

  async githubApi(
    token: string,
    apiPath: string,
    init: { method: string; headers?: Record<string, string>; body?: Uint8Array; signal?: AbortSignal },
  ) {
    const grant = this.gitBox.open<CredentialGrant & { repositories: string[] }>("github-api", token)
    if (!grant?.userId || !grant.repositories?.length || !await activeCredentialGrant(this.store, grant)) return
    if (usesDirectory(this.config) && !await isActiveDirectoryUser(this.store, grant.userId)) return
    // Accept the two GitHub Enterprise prefixes emitted by gh. Only forward a
    // repository REST path or a validated, single-repository GraphQL read.
    let normalized = apiPath.replace(/^\/api\/v3\//, "/")
    let repository: string
    let body: string | Uint8Array | undefined
    if (normalized === "/graphql" || normalized === "/api/graphql") {
      if (init.method !== "POST") return
      const query = relayGraphql(init.body, grant.repositories)
      if (!query) return
      normalized = "/graphql"
      repository = query.repository
      body = query.body
    } else {
      const pathname = normalized.split("?")[0]!
      const match = /^\/repos\/([\w-]+\/[\w.-]+)(?:\/|$)/.exec(pathname)
      const parsed = match && parseRepository(match[1]!)
      if (!parsed || !grant.repositories.includes(parsed.key)) return
      repository = match[1]!
      body = init.body ? new Uint8Array(init.body) : undefined
    }
    const safeHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(init.headers ?? {})) {
      const lower = key.toLowerCase()
      if (["accept", "content-type", "if-none-match", "if-modified-since", "x-github-api-version"].includes(lower)) {
        safeHeaders[lower] = value
      }
    }
    if (normalized === "/graphql") safeHeaders["content-type"] = "application/json"
    const response = await this.github.apiRequest(grant.userId, normalized, {
      repository,
      method: init.method,
      headers: safeHeaders,
      body,
      signal: init.signal,
    })
    if (!await activeCredentialGrant(this.store, grant)) {
      await response.body?.cancel()
      return
    }
    return response
  }

  gitRelay(session: Session, run: Run, repositories: string[]) {
    const userId = humanRunPrincipal(run)
    if (!userId || !session.sandboxId) return
    const parsed = repositories.flatMap(repository => parseGitRepository(repository, this.gitlab) ?? [])
    const allowed = [...new Set(parsed.map(repository => repository.key))]
    if (!allowed.length) return
    const grant: CredentialGrant & { repositories: string[] } = {
      runId: run.id, sessionId: session.id, userId, sandboxId: session.sandboxId,
      writerEpoch: session.writerEpoch, expires: Date.now() + RUN_CREDENTIAL_TTL_MS, repositories: allowed,
    }
    const hosts = [...new Set(parsed.flatMap(repository => repository.gitlab ? [repository.gitlab.host] : []))]
    return {
      baseUrl: new URL("/api/internal/git/", this.config.internalUrl || this.config.publicUrl).toString(),
      token: this.gitBox.seal("git-read", grant),
      // Non-GitHub hosts the runner rewrites to the relay as <baseUrl><host>/...
      ...(hosts.length ? { hosts } : {}),
    }
  }

  gitReadRelay(session: Session, repository: string, run?: Run) {
    if (run && !humanRunPrincipal(run)) throw new Error("A Git read requires a human principal.")
    const parsed = parseGitRepository(repository, this.gitlab)
    if (!parsed) throw new Error("Invalid Git repository.")
    const grant: GitReadGrant = {
      runId: run?.id, sessionId: session.id, userId: run?.initiatorUserId ?? session.userId,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, expires: Date.now() + 120_000,
      repositories: [parsed.key],
    }
    return {
      url: new URL(`/api/internal/git/${parsed.relayPath}.git`, this.config.internalUrl || this.config.publicUrl).href,
      capability: this.gitBox.seal("git-read", grant),
    }
  }

  async gitRead(token: string, repository: string, service: "info/refs" | "git-upload-pack", init: RequestInit) {
    const parsed = parseGitRepository(repository, this.gitlab)
    const grant = this.gitBox.open<GitReadGrant>("git-read", token)
    if (!parsed || !grant?.userId || !grant.repositories?.includes(parsed.key)) return
    const active = async (store: Store) => {
      if (grant.expires <= Date.now() || !grant.sandboxId
        || (usesDirectory(this.config) && !await isActiveDirectoryUser(store, grant.userId))) return false
      if (grant.runId) return !!await activeCredentialGrant(store, { ...grant, runId: grant.runId })
      const session = await store.getSession(grant.sessionId)
      return !!session && session.userId === grant.userId && session.sandboxId === grant.sandboxId
        && session.writerEpoch === grant.writerEpoch && canUseSessionGit(session.status)
    }
    if (!await active(this.store)) return
    const credential = parsed.gitlab
      ? await this.gitlab!.credentials.readToken(grant.userId, parsed.gitlab)
      : await this.github.gitReadAccess(grant.userId, repository)
    if (!await active(this.store)) return
    const upstream = this.upstream(parsed)
    const url = new URL(`${upstream.url}/${service === "info/refs" ? "info/refs" : "git-upload-pack"}`)
    if (service === "info/refs") url.searchParams.set("service", "git-upload-pack")
    const headers = new Headers(init.headers)
    headers.set("authorization", `Basic ${Buffer.from(`${upstream.username}:${credential}`).toString("base64")}`)
    return fetch(url, { ...init, headers, redirect: "error" })
  }

  gitPushRelay(session: Session, input: OpenSessionPullRequest, run?: Run, mode: GitHubWriteMode = "user-or-app") {
    if (run && !humanRunPrincipal(run)) throw new Error("A Git write requires a human principal.")
    const parsed = parseGitRepository(input.repository, this.gitlab)
    if (!parsed) throw new Error("Invalid Git repository.")
    const grant: GitPushGrant = {
      runId: run?.id, sessionId: session.id, userId: run?.initiatorUserId ?? session.userId,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, expires: Date.now() + 120_000,
      repository: input.repository, branch: input.branch, commit: input.commit, nonce: randomUUID(), mode,
    }
    return {
      url: new URL(`/api/internal/git/${parsed.relayPath}.git`, this.config.internalUrl || this.config.publicUrl).href,
      capability: this.gitBox.seal("git-write", grant),
    }
  }

  async gitWrite(capability: string, repository: string, body: Buffer | undefined, signal: AbortSignal,
    onFailure?: (kind: "github_access" | "upstream_timeout" | "upstream_fetch") => void) {
    const parsed = parseGitRepository(repository, this.gitlab)
    const grant = this.gitBox.open<GitPushGrant>("git-write", capability)
    const isProbe = body?.equals(receivePackProbe)
    if (!parsed || !grant || grant.repository !== repository || (body && !isProbe && !allowedGitPush(body, grant))) return
    const active = async (store: Store) => {
      if (grant.expires <= Date.now() || !grant.sandboxId
        || (usesDirectory(this.config) && !await isActiveDirectoryUser(store, grant.userId))) return false
      if (grant.runId) return !!await activeCredentialGrant(store, { ...grant, runId: grant.runId })
      const session = await store.getSession(grant.sessionId)
      return !!session && session.userId === grant.userId && session.sandboxId === grant.sandboxId
        && session.writerEpoch === grant.writerEpoch && canUseSessionGit(session.status)
    }
    if (!await active(this.store)) return
    const token = await (parsed.gitlab
      ? this.gitlab!.credentials.writeToken(grant.userId, parsed.gitlab, grant.branch, grant.mode ?? "linked-user")
      : this.github.gitWriteAccess(grant.userId, repository, grant.branch, grant.mode ?? "linked-user")
    ).catch(error => {
      onFailure?.("github_access")
      throw error
    })
    if (!token || !await active(this.store)) return
    if (body && !isProbe) {
      let admitted = false
      await this.store.updateGatewayGrant(`git-write-used:${grant.nonce}`, async (raw, tx) => {
        if (raw || !await active(tx)) return raw
        admitted = true
        return String(grant.expires)
      })
      if (!admitted) return
    }
    const upstream = this.upstream(parsed)
    const url = new URL(`${upstream.url}/${body ? "git-receive-pack" : "info/refs"}`)
    const headers = new Headers({ authorization: `Basic ${Buffer.from(`${upstream.username}:${token}`).toString("base64")}` })
    if (body) headers.set("content-type", "application/x-git-receive-pack-request")
    else url.searchParams.set("service", "git-receive-pack")
    return fetch(url, { method: body ? "POST" : "GET", body: body && new Uint8Array(body), headers, signal, redirect: "error" }).catch(error => {
      onFailure?.(signal.aborted || (error instanceof DOMException && error.name === "TimeoutError") ? "upstream_timeout" : "upstream_fetch")
      throw error
    })
  }

  private upstream(parsed: NonNullable<ReturnType<typeof parseGitRepository>>) {
    if (parsed.gitlab) return this.gitlab!.gitRemote(parsed.gitlab)
    return { url: `https://github.com/${parsed.owner}/${parsed.name}.git`, username: "x-access-token" }
  }

  async originalRequester(sessionId: string) {
    const runs = (await this.store.listRuns(sessionId)).reverse()
    const original = runs.find(run => humanRunPrincipal(run))
    if (!original) return
    // Pre-broker runs share the system source with newer automatic turns.
    if (runs.some(run => !run.initiatorUserId && (!run.initiatorSource || run.initiatorSource === "system")
      && Date.parse(run.startedAt) <= Date.parse(original.startedAt))) return
    return original
  }

  async requestPullRequestHandoff(run: Run, original: Run, input: OpenSessionPullRequest) {
    const operation = this.pullRequestOperation(input)
    const id = createHash("sha256").update(JSON.stringify([run.id, original.initiatorUserId, operation])).digest("hex")
    const key = `pr-handoff:${run.sessionId}:${id}`
    let created = false
    let pending = false
    await this.store.updateGatewayGrant(key, async raw => {
      const existing = this.box.open<PendingPullRequest>(key, raw)
      if (raw && (!existing || existing.consumed)) return raw
      pending = true
      const createdAt = Date.now()
      if (existing && existing.expires > createdAt) return raw
      created = true
      return this.box.seal(key, {
        id, requestingRunId: run.id, userId: original.initiatorUserId!, input, createdAt, expires: createdAt + 15 * 60_000,
      })
    })
    return { id, created, pending }
  }

  async pendingPullRequests(run: Run) {
    if (!humanRunPrincipal(run)) return []
    const id = await this.approvalId(this.store, run)
    if (!id) return []
    const key = `pr-handoff:${run.sessionId}:${id}`
    const action = this.box.open<PendingPullRequest>(key, await this.store.getGatewayGrant(key))
    if (!action || action.consumed || action.expires <= Date.now() || action.userId !== run.initiatorUserId
      || action.requestingRunId === run.id || Date.parse(run.startedAt) < action.createdAt) return []
    return [{ id, repository: action.input.repository, path: action.input.path, branch: action.input.branch,
      commit: action.input.commit, baseBranch: action.input.baseBranch, title: action.input.title, body: action.input.body }]
  }

  async consumePullRequest(run: Run, id: string, input: OpenSessionPullRequest) {
    if (!humanRunPrincipal(run)) return
    const key = `pr-handoff:${run.sessionId}:${id}`
    let consumed: OpenSessionPullRequest | undefined
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      const action = this.box.open<PendingPullRequest>(key, raw)
      if (!action || action.consumed || action.expires <= Date.now() || action.userId !== run.initiatorUserId
        || this.pullRequestOperation(action.input) !== this.pullRequestOperation(input)) return raw
      const requestingRun = await tx.getRun(action.requestingRunId)
      if (action.requestingRunId === run.id || !requestingRun?.finishedAt || Date.parse(run.startedAt) < action.createdAt
        || await this.approvalId(tx, run) !== id) return raw
      if (!await activeCredentialGrant(tx, {
        runId: run.id, sessionId: run.sessionId, userId: action.userId, writerEpoch: run.writerEpoch,
        sandboxId: run.sandboxId, expires: action.expires,
      })) return raw
      consumed = action.input
      return this.box.seal(key, { ...action, consumed: true })
    })
    return consumed
  }

  private pullRequestOperation(input: OpenSessionPullRequest) {
    return JSON.stringify([input.repository.toLowerCase(), input.path, input.branch, input.commit, input.baseBranch ?? null])
  }

  private async approvalId(store: Store, run: Run) {
    const event = (await store.listEvents(run.sessionId)).find(event => event.runId === run.id && event.kind === "user_message")
    return event?.payload.userId === run.initiatorUserId && typeof event?.payload.text === "string"
      ? pullRequestApprovalId(event.payload.text) : undefined
  }
}

type PendingPullRequest = {
  id: string
  requestingRunId: string
  userId: string
  input: OpenSessionPullRequest
  createdAt: number
  expires: number
  consumed?: boolean
}

type GitReadGrant = Omit<CredentialGrant, "runId" | "userId"> & {
  runId?: string
  userId: string
  repositories: string[]
}

type GitPushGrant = Omit<CredentialGrant, "runId" | "userId"> & {
  runId?: string
  mode?: GitHubWriteMode
  userId: string
  repository: string
  branch: string
  commit: string
  nonce: string
}

export function allowedGitPush(body: Buffer, grant: Pick<GitPushGrant, "branch" | "commit">) {
  const objectId = new RegExp(`^[a-f0-9]{${grant.commit.length}}$`)
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let offset = 0
  while (offset < body.length - 8) {
    const length = body.toString("latin1", offset, offset + 4)
    if (!/^[0-9a-f]{4}$/.test(length)) return false
    const size = Number.parseInt(length, 16)
    const end = offset + size
    if (size < 5 || end > body.length - 8) return false
    let command: string
    try {
      command = decoder.decode(body.subarray(offset + 4, end)).replace(/\n$/, "")
    } catch {
      return false
    }
    offset = end
    if (command.startsWith("shallow ") && objectId.test(command.slice(8))) continue
    if (body.toString("latin1", end, end + 8) !== "0000PACK") return false
    const [update, capabilities, ...extra] = command.split("\0")
    if (extra.length || capabilities?.split(" ").includes("push-options")) return false
    const [old, commit, ref, ...other] = update!.split(" ")
    return !other.length && !!old && objectId.test(old) && !/^0+$/.test(grant.commit)
      && commit === grant.commit && ref === `refs/heads/${grant.branch}`
  }
  return false
}

function mergeGitLabContext(github: RepositoryWorkspaceContext,
  gitlab: NonNullable<Awaited<ReturnType<GitLabProvider["workspaceContext"]>>>): RepositoryWorkspaceContext {
  let catalog: { organization?: string | null; repositories?: unknown[] } = {}
  try {
    catalog = JSON.parse(github.workspaceFiles[".moyai/repositories.json"] ?? "{}")
  } catch {}
  const repositories = [...(Array.isArray(catalog.repositories) ? catalog.repositories : []), ...gitlab.catalog.repositories]
  return {
    ...github,
    promptPrefix: [github.promptPrefix, gitlab.promptPrefix].filter(Boolean).join("\n\n"),
    repositories: [...(github.repositories ?? []), ...gitlab.catalog.repositories.map(repository => repository.fullName)],
    workspaceFiles: {
      ...github.workspaceFiles,
      ".moyai/repositories.json": `${JSON.stringify({ organization: catalog.organization ?? null, repositories }, null, 2)}\n`,
    },
  }
}
