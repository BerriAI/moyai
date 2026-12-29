import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { deserialize, serialize } from "node:v8"
import type { AttachmentStore } from "./attachments.js"
import type { MediaStore } from "./media.js"
import { MemoryStore, type Store } from "./store.js"

type Operation = "read" | "write" | "child" | "lifecycle" | "subscription"
// New Store methods must choose a persistence policy at compile time.
const operations = {
  attachments: "child", media: "child",
  withSession: "write",
  hasUnfinishedRun: "read",
  getGatewayGrant: "read",
  updateGatewayGrant: "write",
  listGatewayGrants: "read",
  init: "lifecycle",
  close: "lifecycle",
  sessionWakes: "read",
  saveWake: "write",
  removeWake: "write",
  sessionGoal: "read",
  saveGoal: "write",
  removeGoal: "write",
  listGoals: "read",
  createSession: "write",
  reuseBotChat: "write",
  getSession: "read",
  sessionExists: "read",
  listFolders: "read",
  setDefaultFolder: "write",
  saveFolder: "write",
  deleteFolder: "write",
  moveSession: "write",
  listSessions: "read",
  participatedSessions: "read",
  pinSession: "write",
  searchSessions: "read",
  hideBotSessions: "write",
  conversationPage: "read",
  updateSession: "write",
  acknowledgeAsk: "write",
  deleteSession: "write",
  incrementWriterEpoch: "write",
  saveImage: "write",
  getImage: "read",
  saveLocalHandoff: "write",
  listLocalHandoffs: "read",
  getLocalHandoff: "read",
  withTaskLock: "write",
  findTask: "read",
  countTasks: "read",
  automationRunStatuses: "read",
  noteAutomationRun: "write",
  nextAutomationAttempt: "write",
  recordAutomationOutcome: "write",
  createRun: "write",
  getRun: "read",
  githubPermissionDenials: "read",
  recordGitHubPermissionDenial: "write",
  getMoyaiApiDenial: "read",
  recordMoyaiApiDenial: "write",
  clearMoyaiApiDenials: "write",
  claimRunTiming: "write",
  findRunByOperationKey: "read",
  openTurn: "read",
  getRunAuthor: "read",
  listRuns: "read",
  countRunsBySession: "read",
  latestRunStatuses: "read",
  hasCompletedRun: "read",
  pendingBotChatHandoff: "read",
  updateRun: "write",
  clearSlackPreview: "write",
  appendEvent: "write",
  listEvents: "read",
  lastPublication: "read",
  listPublications: "read",
  latestAnswers: "read",
  previewSessionId: "read",
  previewIdByName: "read",
  consumePreviewTicket: "write",
  subscribeEvents: "subscription",
  subscribeSessions: "subscription",
  isEventPushConnected: "subscription",
  copyTranscript: "write",
  latestSwitch: "read",
  turnStart: "read",
  pendingTaskFollowup: "read",
  latestUserMessage: "read",
  recentTranscript: "read",
  createApproval: "write",
  getApproval: "read",
  listApprovals: "read",
  listPendingApprovals: "read",
  changeApproval: "write",
  expirePendingApprovals: "write",
  upsertBot: "write",
  listBots: "read",
  getBot: "read",
  botInUse: "read",
  deleteBot: "write",
  listOutcomes: "read",
  getOutcome: "read",
  upsertOutcome: "write",
  deleteOutcome: "write",
  getOutcomeData: "read",
  updateOutcomeData: "write",
  addOutcomePost: "write",
  listOutcomePosts: "read",
  upsertAutomation: "write",
  listAutomations: "read",
  getAutomation: "read",
  deleteAutomation: "write",
  upsertConnection: "write",
  listConnections: "read",
  deleteConnection: "write",
  claimWebhookStart: "write",
  releaseWebhookStart: "write",
  recordWebhookDelivery: "write",
  hasWebhookDelivery: "read",
  deleteWebhookDelivery: "write",
  upsertSessionPullRequest: "write",
  getSessionPullRequest: "read",
  updateSessionPullRequest: "write",
  duePullRequestCloses: "read",
  listSessionPullRequests: "read",
  getUser: "read",
  findUserByGrant: "read",
  findSignInAccount: "read",
  listUsers: "read",
  ensureUser: "write",
  createUser: "write",
  createFirstAdmin: "write",
  updateUser: "write",
  deleteUser: "write",
  hasActiveAdmin: "read",
  getSetting: "read",
  putSetting: "write",
  initSetting: "write",
  withSettingLock: "write",
  withDirectoryLock: "write",
  listSandboxPlugins: "read",
  getSandboxPlugin: "read",
  upsertSandboxPlugin: "write",
  deleteSandboxPlugin: "write",
} as const satisfies Record<keyof Store, Operation>
const attachmentOperations = { open: "write", draft: "write", discard: "write", claim: "write", read: "read", readImport: "read" } as const satisfies Record<keyof AttachmentStore, Operation>
const mediaOperations = { save: "write", markPublished: "write", get: "read", read: "read" } as const satisfies Record<keyof MediaStore, Operation>
const magic = Buffer.from("moyai-local-store-v1\n")
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest()

function encode(snapshot: unknown) {
  const body = serialize(snapshot)
  return Buffer.concat([magic, digest(body), body])
}
function decode(bytes: Buffer): unknown {
  const body = bytes.subarray(magic.length + 32)
  if (!bytes.subarray(0, magic.length).equals(magic) || !bytes.subarray(magic.length, magic.length + 32).equals(digest(body))) {
    throw new Error("The local store has an unsupported format or is damaged.")
  }
  return deserialize(body)
}

interface Transaction { active: boolean; before?: Buffer }

/** A single local workspace. A successful mutation is on disk before its caller continues. */
export class LocalStore extends MemoryStore {
  private readonly context = new AsyncLocalStorage<Transaction>()
  private queue: Promise<void> = Promise.resolve()
  private initialized = false
  private closing = false
  private failure?: Error
  private readonly token = randomUUID()
  private readonly lockPath: string
  private locked = false

  private constructor(private readonly path: string) {
    super()
    this.lockPath = path + ".lock"
    this.wrap(this, operations)
    this.wrap(this.attachments, attachmentOperations)
    this.wrap(this.media, mediaOperations)
  }

  static async open(path: string): Promise<LocalStore> {
    const store = new LocalStore(path)
    await store.init()
    return store
  }

  override async init() {
    if (this.initialized) return
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    chmodSync(dirname(this.path), 0o700)
    this.acquireLock()
    try {
      let fd: number | undefined
      try {
        fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW)
        this.restore(decode(readFileSync(fd)))
        chmodSync(this.path, 0o600)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      } finally { if (fd !== undefined) closeSync(fd) }
      this.initialized = true
    } catch (error) {
      this.releaseLock()
      throw new Error(`Could not open local Moyai data at ${this.path}. Existing data was left unchanged.`, { cause: error })
    }
  }

  private acquireLock() {
    const prepared = `${this.lockPath}.${this.token}.tmp`
    mkdirSync(prepared, { mode: 0o700 })
    try {
      const fd = openSync(join(prepared, this.ownerFile()), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, token: this.token })); fsyncSync(fd) } finally { closeSync(fd) }
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          // Publish an already populated directory. Rename cannot replace another populated lock,
          // but safely replaces an empty directory left by interrupted cleanup.
          renameSync(prepared, this.lockPath)
          this.locked = true
          return
        } catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
        }
        try {
          const entries = readdirSync(this.lockPath)
          if (!entries.length) continue
          if (entries.length !== 1 || !/^owner-[a-f0-9-]{36}$/.test(entries[0]!)) throw new Error(`The local workspace lock is invalid: ${this.lockPath}`)
          const file = join(this.lockPath, entries[0]!)
          const owner = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; token?: unknown }
          if (!Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 0 || entries[0] !== `owner-${owner.token}`) {
            throw new Error(`The local workspace lock is invalid: ${this.lockPath}`)
          }
          try { process.kill(Number(owner.pid), 0) } catch (probe) {
            if ((probe as NodeJS.ErrnoException).code === "ESRCH") {
              // A competing reclaimer can replace the directory, but its token is different.
              // Never unlink a generic owner path or recursively remove this directory.
              unlinkSync(file)
              this.removeEmptyLock()
              continue
            }
          }
          throw new Error(`This local Moyai workspace is already open (process ${owner.pid}). Close it before starting another instance.`)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
          throw error
        }
      }
    } finally { rmSync(prepared, { recursive: true, force: true }) }
    throw new Error("Could not acquire the local Moyai workspace lock. Try starting again.")
  }

  private ownerFile() { return `owner-${this.token}` }

  private removeEmptyLock() {
    try { rmdirSync(this.lockPath) } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }

  private releaseLock() {
    if (!this.locked) return
    try {
      unlinkSync(join(this.lockPath, this.ownerFile()))
      this.removeEmptyLock()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    } finally { this.locked = false }
  }

  private wrap(target: object, classification: Record<string, Operation>) {
    const methods = target as Record<string, unknown>
    for (const [name, kind] of Object.entries(classification)) {
      if (kind !== "read" && kind !== "write") continue
      const original = methods[name]
      if (typeof original !== "function") throw new Error(`Missing local store method: ${name}`)
      methods[name] = (...args: unknown[]) => this.run(kind, () => original.apply(target, args))
    }
  }

  private run<T>(kind: "read" | "write", work: () => Promise<T>): Promise<T> {
    const nested = this.context.getStore()
    if (nested?.active) {
      if (kind === "write" && !nested.before) nested.before = serialize(this.snapshot())
      return work()
    }
    if (this.closing) return Promise.reject(new Error("The local Moyai store is closed."))
    const result = this.queue.then(async () => {
      if (!this.initialized) throw new Error("The local Moyai store is not initialized.")
      if (this.failure) throw this.failure
      const transaction: Transaction = { active: true }
      return this.context.run(transaction, async () => {
        try {
          if (kind === "write") transaction.before = serialize(this.snapshot())
          const result = await work()
          if (transaction.before) {
            try { this.commit() } catch (error) {
              this.failure = new Error("Could not save local Moyai data. Stop Moyai and check the data directory before restarting.", { cause: error })
              throw this.failure
            }
          }
          return result
        } catch (error) {
          if (transaction.before) this.restore(deserialize(transaction.before))
          throw error
        } finally { transaction.active = false }
      })
    })
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private commit() {
    if (JSON.parse(readFileSync(join(this.lockPath, this.ownerFile()), "utf8")).token !== this.token) throw new Error("The local workspace lock changed.")
    const temporary = `${this.path}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      writeFileSync(fd, encode(this.snapshot()))
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temporary, this.path)
      const directory = openSync(dirname(this.path), constants.O_RDONLY)
      try { fsyncSync(directory) } finally { closeSync(directory) }
    } finally {
      if (fd !== undefined) closeSync(fd)
      rmSync(temporary, { force: true })
    }
  }

  override async close() {
    if (this.closing) { await this.queue; return }
    this.closing = true
    await this.queue
    try { await super.close() } finally { this.releaseLock() }
  }
}
