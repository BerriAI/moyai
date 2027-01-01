import { createHash, randomUUID } from "node:crypto"
import { canUseSessionGit, type OpenSessionPullRequest, type Run, type Session } from "@moyai/shared"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { safeGitHubApiPath, type GitHubAccess, type GitHubWriteMode, type RepositoryWorkspaceContext } from "../github.js"
import type { SecretBox } from "../workspace/messages.js"
import { GitHubProvider } from "../git-providers/github.js"
import { GitProviderRegistry, type RepoRoute } from "../git-providers/registry.js"
import { emptyWorkspace, repositoryWorkspace } from "../git-providers/workspace.js"
import { relayGraphql } from "./github-graphql.js"
import { activeCredentialGrant, githubPrincipal, humanRunPrincipal, inheritedTaskScope, runPrincipal, turnGrantExpiry, type CredentialGrant } from "./grants.js"

const receivePackProbe = Buffer.from("0000")

function parseRepository(repository: string) {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(repository)
  if (!match || match[0] !== repository || match[2] === "." || match[2]!.includes("..")) return
  return { owner: match[1]!, name: match[2]!, key: repository.toLowerCase() }
}

export function pullRequestApprovalId(text: string) {
  return /^approve pr ([a-f0-9]{64})$/.exec(text.trim())?.[1]
}

export class GitHubCredentials {
  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly github: GitHubAccess,
    private readonly box: SecretBox, private readonly gitBox: SecretBox,
    private readonly providers = new GitProviderRegistry([new GitHubProvider(github)])) {}

  async context(run: Run): Promise<RepositoryWorkspaceContext> {
    const userId = await githubPrincipal(this.store, run)
    if (userId && !await inheritedTaskScope(this.store, run)) {
      // A bot's schedule holds only the owner's GitHub access, not their other Git hosts.
      const others = await runPrincipal(this.store, run) ? this.providers.all().filter(provider => provider.id !== "github") : []
      return repositoryWorkspace(this.github.workspaceContext(userId), others, userId)
    }
    return emptyWorkspace()
  }

  /** Repositories a bot using the Moyai GitHub App identity may reach: the ones its owner can see. */
  async appRepositories(ownerId: string) {
    const { repositories } = await this.github.repositoryCatalog(ownerId)
    return repositories.filter(repository => !repository.archived).map(repository => repository.fullName)
  }

  async workspaceEnv(session: Session, run: Run, context: RepositoryWorkspaceContext) {
    const relay = await this.gitRelay(session, run, context.repositories ?? [])
    const apiRelay = await this.apiRelay(session, run, context.repositories ?? [])
    const committer = context.env.MOYAI_GIT_COMMITTER
    return {
      env: {
        ...(committer ? { MOYAI_GIT_COMMITTER: committer } : {}),
        ...(relay ? { MOYAI_GIT_READ_RELAY: JSON.stringify({ ...relay, identities: context.gitIdentities }) } : {}),
        ...(apiRelay ? { MOYAI_GITHUB_API_RELAY: JSON.stringify(apiRelay) } : {}),
      },
      redactions: [
        ...(relay ? [relay.token] : []),
        ...(apiRelay ? [apiRelay.token] : []),
      ],
    }
  }

  async openPullRequest(run: Run, input: OpenSessionPullRequest, push: () => Promise<void>, assertActive: () => Promise<void>,
    mode: GitHubWriteMode = "user-or-app") {
    const userId = await githubPrincipal(this.store, run)
    if (!userId) throw new Error("Pull requests require a linked user.")
    return (await this.providers.route(input.repository)).provider.changes.open(userId, input, () => push(), assertActive, mode)
  }

  async apiRelay(session: Session, run: Run, repositories: string[]) {
    const userId = await githubPrincipal(this.store, run)
    if (!userId || !session.sandboxId) return
    const allowed = [...new Set(repositories.flatMap(repository => parseRepository(repository)?.key ?? []))]
    if (!allowed.length) return
    const grant: CredentialGrant & { repositories: string[] } = {
      runId: run.id, sessionId: session.id, userId, sandboxId: session.sandboxId,
      writerEpoch: session.writerEpoch, ...turnGrantExpiry(), repositories: allowed,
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
    // Accept the two GitHub Enterprise prefixes emitted by gh. Credentials go only to a granted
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
      if (!parsed || !grant.repositories.includes(parsed.key)) {
        // Outside the grant, a live run can read what GitHub serves to anyone, with no credential.
        if ((init.method !== "GET" && init.method !== "HEAD") || !safeGitHubApiPath(normalized)) return
        const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "moyai" }
        for (const [key, value] of Object.entries(init.headers ?? {})) {
          if (["accept", "if-none-match", "if-modified-since", "x-github-api-version"].includes(key.toLowerCase())) headers[key.toLowerCase()] = value
        }
        // The checked path starts with one slash; keeping it in the literal pins the host.
        let url = `https://api.github.com/${normalized.slice(1)}`
        for (let hop = 0; ; hop++) {
          const response = await fetch(url, { method: init.method, headers, redirect: "manual", signal: init.signal })
          // GitHub redirects a renamed or transferred repository to its new API path. Never leave the API host.
          const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null
          const next = location ? URL.parse(location, url) : null
          if (next?.origin === "https://api.github.com" && hop < 3) {
            await response.body?.cancel()
            url = next.href
            continue
          }
          if (await activeCredentialGrant(this.store, grant)) return response
          await response.body?.cancel()
          return
        }
      }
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

  async gitRelay(session: Session, run: Run, repositories: string[]) {
    const userId = await githubPrincipal(this.store, run)
    if (!userId || !session.sandboxId) return
    const resolved = await this.providers.resolveMany(repositories)
    const parsed = repositories.flatMap((repository, index) => {
      const route = resolved[index]
      return route ? [{ ...route, key: repository.toLowerCase() }] : []
    })
    const allowed = [...new Set(parsed.map(repository => repository.key))]
    if (!allowed.length) return
    const grant: CredentialGrant & { repositories: string[] } = {
      runId: run.id, sessionId: session.id, userId, sandboxId: session.sandboxId,
      writerEpoch: session.writerEpoch, ...turnGrantExpiry(), repositories: allowed,
    }
    const hosts = [...new Set(parsed.flatMap(repository => repository.provider.id === "github" ? [] : [repository.repo.host]))]
    return {
      baseUrl: new URL("/api/internal/git/", this.config.internalUrl || this.config.publicUrl).toString(),
      token: this.gitBox.seal("git-read", grant),
      // Non-GitHub hosts the runner rewrites to the relay as <baseUrl><host>/...
      ...(hosts.length ? { hosts } : {}),
    }
  }

  async gitReadRelay(session: Session, repository: string, run?: Run) {
    if (run && !await githubPrincipal(this.store, run)) throw new Error("A Git read requires a human principal.")
    const parsed = await this.providers.resolve(repository)
    if (!parsed) throw new Error("Invalid Git repository.")
    const grant: GitReadGrant = {
      runId: run?.id, sessionId: session.id, userId: run?.initiatorUserId ?? session.userId,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, expires: Date.now() + 120_000,
      repositories: [repository.toLowerCase()],
    }
    return {
      url: new URL(`/api/internal/git/${repository}.git`, this.config.internalUrl || this.config.publicUrl).href,
      capability: this.gitBox.seal("git-read", grant),
    }
  }

  async gitRead(token: string, repository: string, service: "info/refs" | "git-upload-pack", init: RequestInit) {
    const parsed = await this.providers.resolve(repository)
    const push = this.gitBox.open<GitPushGrant>("git-write", token)
    // A push may read its own repository, so Git can negotiate which commits GitHub already has.
    const grant: GitReadGrant | null = push ? { ...push, repositories: [push.repository.toLowerCase()] }
      : this.gitBox.open<GitReadGrant>("git-read", token)
    if (!parsed || !grant?.userId) return
    // Outside the grant, only a live run read grant can clone public GitHub repositories, anonymously.
    const anonymous = !grant.repositories?.includes(repository.toLowerCase())
    if (anonymous && (!grant.runId || push || parsed.provider.id !== "github")) return
    const active = async (store: Store) => {
      if (!grant.sandboxId
        || (usesDirectory(this.config) && !await isActiveDirectoryUser(store, grant.userId))) return false
      if (grant.runId) return !!await activeCredentialGrant(store, { ...grant, runId: grant.runId })
      if (grant.expires <= Date.now()) return false
      const session = await store.getSession(grant.sessionId)
      return !!session && session.userId === grant.userId && session.sandboxId === grant.sandboxId
        && session.writerEpoch === grant.writerEpoch && canUseSessionGit(session.status)
    }
    if (!await active(this.store)) return
    if (anonymous) {
      const { url, headers } = gitUpstream(parsed, service, undefined, init.headers)
      if (service === "info/refs") url.searchParams.set("service", "git-upload-pack")
      const response = await fetch(url, { ...init, headers, redirect: "error" })
      if (response.ok) return response
      await response.body?.cancel()
      // GitHub answers 401 for private or missing repositories; 404 stops Git asking for credentials.
      return new Response(null, { status: 404 })
    }
    const credential = await parsed.provider.credentials.readToken(grant.userId, parsed.repo)
    if (!await active(this.store)) return
    const { url, headers } = gitUpstream(parsed, service === "info/refs" ? "info/refs" : "git-upload-pack", credential, init.headers)
    if (service === "info/refs") url.searchParams.set("service", "git-upload-pack")
    return fetch(url, { ...init, headers, redirect: "error" })
  }

  async gitPushRelay(session: Session, input: OpenSessionPullRequest, run?: Run, mode: GitHubWriteMode = "user-or-app") {
    if (run && !await githubPrincipal(this.store, run)) throw new Error("A Git write requires a human principal.")
    const parsed = await this.providers.resolve(input.repository)
    if (!parsed) throw new Error("Invalid Git repository.")
    const grant: GitPushGrant = {
      runId: run?.id, sessionId: session.id, userId: run?.initiatorUserId ?? session.userId,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, expires: Date.now() + 120_000,
      repository: input.repository, branch: input.branch, commit: input.commit, nonce: randomUUID(), mode,
    }
    return {
      url: new URL(`/api/internal/git/${input.repository}.git`, this.config.internalUrl || this.config.publicUrl).href,
      capability: this.gitBox.seal("git-write", grant),
    }
  }

  async gitWrite(capability: string, repository: string, body: Buffer | undefined, signal: AbortSignal,
    onFailure?: (kind: "github_access" | "upstream_timeout" | "upstream_fetch") => void) {
    const parsed = await this.providers.resolve(repository)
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
    const token = await parsed.provider.credentials.writeToken(grant.userId, parsed.repo, grant.branch, grant.mode ?? "linked-user").catch(error => {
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
    const { url, headers } = gitUpstream(parsed, body ? "git-receive-pack" : "info/refs", token)
    if (body) headers.set("content-type", "application/x-git-receive-pack-request")
    else url.searchParams.set("service", "git-receive-pack")
    return fetch(url, { method: body ? "POST" : "GET", body: body && new Uint8Array(body), headers, signal, redirect: "error" }).catch(error => {
      onFailure?.(signal.aborted || (error instanceof DOMException && error.name === "TimeoutError") ? "upstream_timeout" : "upstream_fetch")
      throw error
    })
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
    if (!await runPrincipal(this.store, run)) return []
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
    if (!await runPrincipal(this.store, run)) return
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

function gitUpstream({ provider, repo }: RepoRoute, service: "info/refs" | "git-upload-pack" | "git-receive-pack", token: string | undefined,
  init?: ConstructorParameters<typeof Headers>[0]) {
  const remote = provider.gitRemote(repo)
  const url = new URL(remote.origin)
  url.pathname = `${remote.path}/${service}`
  const headers = new Headers(init)
  headers.delete("authorization")
  if (token) headers.set("authorization", `Basic ${Buffer.from(`${remote.username}:${token}`).toString("base64")}`)
  return { url, headers }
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
