import { createHash, randomBytes, randomUUID } from "node:crypto"
import { canUseSessionGit, type OpenSessionPullRequest, type Run, type Session } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { usesDirectory } from "../auth/auth.js"
import { findDirectoryUser, isActiveDirectoryUser } from "../auth/accounts.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import type { GitHubAccess, RepositoryWorkspaceContext } from "../github.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { assertWorkspaceEncryptionSecret, SecretBox } from "../workspace/messages.js"

const fallbackRelaySecret = randomBytes(32).toString("base64url")

function parseRepository(repository: string) {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(repository)
  if (!match || match[0] !== repository || match[2] === "." || match[2]!.includes("..")) return
  return { owner: match[1]!, name: match[2]!, key: repository.toLowerCase() }
}

export type CredentialGrant = {
  runId: string
  sessionId: string
  userId: string | null
  writerEpoch: number
  sandboxId: string | null
  expires: number
}

export function pullRequestApprovalId(text: string) {
  return /^approve pr ([a-f0-9]{64})$/.exec(text.trim())?.[1]
}

export async function activeCredentialGrant(store: Store, grant: CredentialGrant) {
  if (!Number.isFinite(grant.expires) || grant.expires <= Date.now() || !grant.sandboxId) return
  const [run, session] = await Promise.all([store.getRun(grant.runId), store.getSession(grant.sessionId)])
  if (!run || !session || run.finishedAt || !["running", "waiting_approval"].includes(run.status)
    || run.sessionId !== session.id || session.status === "archived"
    || (run.initiatorUserId ?? null) !== grant.userId || run.writerEpoch !== grant.writerEpoch
    || session.writerEpoch !== grant.writerEpoch || run.sandboxId !== grant.sandboxId
    || session.sandboxId !== grant.sandboxId) return
  return { run, session }
}

export function humanRunPrincipal(run: Run) {
  return run.initiatorSource === "automation" ? null : run.initiatorUserId ?? null
}

export async function automationMcpCreator(store: Store, run: Run, session: Session) {
  if (run.initiatorSource !== "automation" || !run.initiatorUserId || !session.automationId ||
      run.sessionId !== session.id || session.taskKey !== run.operationKey) return
  const [automation, creator] = await Promise.all([
    store.getAutomation(session.automationId), findDirectoryUser(store, run.initiatorUserId),
  ])
  if (!automation || automation.ownerId !== run.initiatorUserId || session.userId !== automation.ownerId ||
      !creator || creator.disabled || creator.teamId !== session.teamId) return
  return creator
}

export class CredentialBroker {
  private readonly box: SecretBox
  private readonly gitBox: SecretBox

  constructor(private readonly config: AppConfig, private readonly store: Store, readonly github: GitHubAccess,
    private readonly gateway: LiteLLMGateway) {
    this.box = new SecretBox(config.sessionSecret)
    this.gitBox = new SecretBox(config.sessionSecret.length >= 32 ? config.sessionSecret : fallbackRelaySecret, "moyai-git-relay-v1")
  }

  async gatewayAccess(run: Run, session: Session, traceparent: string, tools: boolean, revision?: string,
    skills?: Parameters<LiteLLMGateway["runnerAccess"]>[5], mcp?: Parameters<LiteLLMGateway["runnerAccess"]>[6]) {
    if (run.initiatorSource !== "automation") {
      return this.gateway.runnerAccess(humanRunPrincipal(run), run.id, traceparent, tools, revision, skills, mcp)
    }
    const service = await this.gateway.runnerAccess(null, run.id, traceparent)
    const creator = mcp === "task" && await automationMcpCreator(this.store, run, session)
    if (!creator) return service
    try {
      const access = await this.gateway.runnerAccess(run.initiatorUserId ?? null, run.id, traceparent, false, undefined, undefined, "task")
      return access.teamId === creator.teamId ? { ...service, gatewayMcpToken: access.gatewayMcpToken } : service
    } catch (error) {
      if (error instanceof SignInRequired) return service
      throw error
    }
  }

  async githubContext(run: Run): Promise<RepositoryWorkspaceContext> {
    const userId = humanRunPrincipal(run)
    if (userId) return this.github.workspaceContext(userId)
    return { promptPrefix: "", workspaceFiles: { ".moyai/repositories.json": '{"organization":null,"repositories":[]}\n' }, env: {} }
  }

  openPullRequest(run: Run, input: OpenSessionPullRequest, push: () => Promise<void>, assertActive: () => Promise<void>) {
    const userId = humanRunPrincipal(run)
    if (!userId) throw new Error("Pull requests require a linked user.")
    return this.github.openSessionPullRequest(userId, input, () => push(), assertActive)
  }

  gitRelay(session: Session, run: Run, repositories: string[]) {
    const userId = humanRunPrincipal(run)
    if (!userId || !session.sandboxId) return
    const allowed = [...new Set(repositories.flatMap(repository => parseRepository(repository)?.key ?? []))]
    if (!allowed.length) return
    const grant: CredentialGrant & { repositories: string[] } = {
      runId: run.id, sessionId: session.id, userId, sandboxId: session.sandboxId,
      writerEpoch: session.writerEpoch, expires: Date.now() + RUN_CREDENTIAL_TTL_MS, repositories: allowed,
    }
    return {
      baseUrl: new URL("/api/internal/git/", this.config.internalUrl || this.config.publicUrl).toString(),
      token: this.gitBox.seal("git-read", grant),
    }
  }

  async gitRead(token: string, repository: string, service: "info/refs" | "git-upload-pack", init: RequestInit) {
    const parsed = parseRepository(repository)
    const grant = this.gitBox.open<CredentialGrant & { repositories: string[] }>("git-read", token)
    if (!parsed || !grant?.userId || !grant.repositories?.includes(parsed.key) || !await activeCredentialGrant(this.store, grant)) return
    if (usesDirectory(this.config) && !await isActiveDirectoryUser(this.store, grant.userId)) return
    const credential = await this.github.gitReadAccess(grant.userId, repository)
    if (!await activeCredentialGrant(this.store, grant)) return
    const url = new URL("https://github.com")
    url.pathname = `/${parsed.owner}/${parsed.name}.git/${service === "info/refs" ? "info/refs" : "git-upload-pack"}`
    if (service === "info/refs") url.searchParams.set("service", "git-upload-pack")
    const headers = new Headers(init.headers)
    headers.set("authorization", `Basic ${Buffer.from(`x-access-token:${credential}`).toString("base64")}`)
    return fetch(url, { ...init, headers, redirect: "error" })
  }

  gitPushRelay(session: Session, input: OpenSessionPullRequest, run?: Run) {
    if (run && !humanRunPrincipal(run)) throw new Error("A Git write requires a human principal.")
    const parsed = parseRepository(input.repository)
    if (!parsed) throw new Error("Invalid GitHub repository.")
    const grant: GitPushGrant = {
      runId: run?.id, sessionId: session.id, userId: run?.initiatorUserId ?? session.userId,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, expires: Date.now() + 120_000,
      repository: input.repository, branch: input.branch, commit: input.commit, nonce: randomUUID(),
    }
    return {
      url: new URL(`/api/internal/git/${parsed.owner}/${parsed.name}.git`, this.config.internalUrl || this.config.publicUrl).href,
      capability: this.gitBox.seal("git-write", grant),
    }
  }

  async gitWrite(capability: string, repository: string, body: Buffer | undefined, signal: AbortSignal) {
    const parsed = parseRepository(repository)
    const grant = this.gitBox.open<GitPushGrant>("git-write", capability)
    if (!parsed || !grant || grant.repository !== repository || (body && !allowedGitPush(body, grant))) return
    const active = async (store: Store) => {
      if (grant.expires <= Date.now() || !grant.sandboxId
        || (usesDirectory(this.config) && !await isActiveDirectoryUser(store, grant.userId))) return false
      if (grant.runId) return !!await activeCredentialGrant(store, { ...grant, runId: grant.runId })
      const session = await store.getSession(grant.sessionId)
      return !!session && session.userId === grant.userId && session.sandboxId === grant.sandboxId
        && session.writerEpoch === grant.writerEpoch && canUseSessionGit(session.status)
    }
    if (!await active(this.store)) return
    const token = await this.github.gitWriteAccess(grant.userId, repository, grant.branch)
    if (!token || !await active(this.store)) return
    if (body) {
      let admitted = false
      await this.store.updateGatewayGrant(`git-write-used:${grant.nonce}`, async (raw, tx) => {
        if (raw || !await active(tx)) return raw
        admitted = true
        return String(grant.expires)
      })
      if (!admitted) return
    }
    const url = new URL("https://github.com")
    url.pathname = `/${parsed.owner}/${parsed.name}.git/${body ? "git-receive-pack" : "info/refs"}`
    const headers = new Headers({ authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` })
    if (body) headers.set("content-type", "application/x-git-receive-pack-request")
    else url.searchParams.set("service", "git-receive-pack")
    return fetch(url, { method: body ? "POST" : "GET", body: body && new Uint8Array(body), headers, signal, redirect: "error" })
  }

  async secrets(userId: string) {
    const key = `user-secrets:${userId}`
    return this.box.open<Record<string, string>>(key, await this.store.getGatewayGrant(key)) ?? {}
  }

  async changeSecret(userId: string, name: string, value: string | null) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    const key = `user-secrets:${userId}`
    await this.store.updateGatewayGrant(key, async raw => {
      const saved = this.box.open<Record<string, string>>(key, raw) ?? {}
      if (value === null) delete saved[name]
      else Object.defineProperty(saved, name, { value, enumerable: true, configurable: true, writable: true })
      return Object.keys(saved).length ? this.box.seal(key, saved) : null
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

type GitPushGrant = Omit<CredentialGrant, "runId" | "userId"> & {
  runId?: string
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
