import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { DefaultDeserializer, DefaultSerializer, deserialize } from "node:v8"
import { exact, type AttachmentStore, type Bytes } from "./attachments.js"
import type { MediaStore } from "./media.js"
import { MemoryStore, type Store } from "./store.js"

type Operation = "read" | "write" | "child" | "lifecycle" | "subscription"
// New Store methods must choose a persistence policy at compile time.
const operations = {
  attachments: "child", media: "child", slice: "child",
  withSession: "write",
  afterCommit: "lifecycle",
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
  runReply: "read",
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
  slackChannelDenials: "read",
  recordSlackChannelDenial: "write",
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
  countToolUse: "read",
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
  sessionsWakingParent: "read",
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
const magic = Buffer.from("moyai-local-store-v2\n")
// Written before file bytes moved out of the snapshot. Opening one rewrites it in the current format.
const inlineMagic = Buffer.from("moyai-local-store-v1\n")
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest()

type Blobs = Map<string, Buffer>
// Stored buffers are never changed in place, so each is hashed once.
const names = new WeakMap<Buffer, string>()
function blobName(bytes: Buffer) {
  let name = names.get(bytes)
  if (!name) names.set(bytes, name = digest(bytes).toString("hex"))
  return name
}

/** Serializes records with each file's bytes replaced by its hash, so a chat update never rewrites files. */
class RecordSerializer extends DefaultSerializer {
  readonly blobs: Blobs = new Map()
  _writeHostObject(value: Buffer) {
    if (!Buffer.isBuffer(value)) throw new Error("The local store only saves file bytes as buffers.")
    const name = blobName(value)
    this.blobs.set(name, value)
    this.writeRawBytes(Buffer.from(name, "hex"))
  }
}
class RecordDeserializer extends DefaultDeserializer {
  constructor(body: Buffer, private readonly blob: (name: string) => Buffer) { super(body) }
  _readHostObject() { return this.blob(Buffer.from(this.readRawBytes(32)).toString("hex")) }
}
function pack(snapshot: unknown) {
  const serializer = new RecordSerializer()
  serializer.writeHeader()
  serializer.writeValue(snapshot)
  return { body: serializer.releaseBuffer(), blobs: serializer.blobs }
}
function unpack(body: Buffer, blob: (name: string) => Buffer): unknown {
  const deserializer = new RecordDeserializer(body, blob)
  deserializer.readHeader()
  return deserializer.readValue()
}
function checkedBody(bytes: Buffer) {
  const body = bytes.subarray(magic.length + 32)
  const inline = bytes.subarray(0, magic.length).equals(inlineMagic)
  if ((!inline && !bytes.subarray(0, magic.length).equals(magic)) || !bytes.subarray(magic.length, magic.length + 32).equals(digest(body))) {
    throw new Error("The local store has an unsupported format or is damaged.")
  }
  return { body, inline }
}
function syncDirectory(path: string) {
  const directory = openSync(path, constants.O_RDONLY)
  try { fsyncSync(directory) } finally { closeSync(directory) }
}

/** Read a file before its transaction: a slow upload must not hold the store. */
async function received<T extends Bytes>(source: T): Promise<T> {
  const pieces: Buffer[] = []
  for await (const piece of exact(source)) pieces.push(piece)
  source.signal.throwIfAborted()
  return { ...source, read: async () => Readable.from(pieces) }
}

interface Transaction { active: boolean; writes: boolean; committed: (() => void)[] }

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
  private readonly blobDir: string
  // The last committed records and the files they name, which a failed transaction returns to.
  private saved: { body: Buffer; blobs: Blobs } = { body: Buffer.alloc(0), blobs: new Map() }

  private constructor(private readonly path: string) {
    super()
    this.lockPath = path + ".lock"
    this.blobDir = path + ".files"
    this.wrap(this, operations)
    this.wrap(this.attachments, attachmentOperations)
    this.wrap(this.media, mediaOperations)
    this.receiveFirst()
  }

  private receiveFirst() {
    const { attachments, media } = this
    const draft = attachments.draft.bind(attachments), open = attachments.open.bind(attachments), save = media.save.bind(media)
    attachments.draft = async (owner, file, bytes, options) => draft(owner, file, await received(bytes), options)
    attachments.open = async source => {
      // A file imported earlier is served without downloading it again.
      const imported = await attachments.readImport(source.sessionId, source.reference)
      const file = imported ? source : await received(source)
      return this.forSession(source.sessionId, () => open(file))
    }
    media.save = async source => {
      const file = await received(source)
      return this.forSession(source.sessionId, () => save(file))
    }
  }

  /** The chat may be deleted while its file arrives. Nothing would remove a file saved after that. */
  private forSession<T>(sessionId: string, work: () => Promise<T>) {
    return this.run("write", async () => {
      if (!await this.sessionExists(sessionId)) throw new Error("Attachment expired.")
      return work()
    })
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
        const { body, inline } = checkedBody(readFileSync(fd))
        chmodSync(this.path, 0o600)
        if (inline) {
          this.restore(deserialize(body))
          this.commit()
        } else {
          const blobs: Blobs = new Map()
          this.restore(unpack(body, name => {
            let bytes = blobs.get(name)
            if (!bytes) blobs.set(name, bytes = this.readBlob(name))
            return bytes
          }))
          this.saved = { body, blobs }
        }
      } catch (error) {
        // Only a missing store is a new workspace. A missing file inside one is damage.
        if (fd !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        this.saved = pack(this.snapshot())
      } finally { if (fd !== undefined) closeSync(fd) }
      this.sweepBlobs()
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

  protected override adoptSlice(instance: object, operations: Record<string, Operation>) {
    this.wrap(instance, operations)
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

  /** Inside a transaction the callback waits until its records are on disk, and a failed one drops it. */
  override afterCommit(callback: () => void): void {
    const transaction = this.context.getStore()
    if (transaction?.active) transaction.committed.push(callback)
    else callback()
  }

  private run<T>(kind: "read" | "write", work: () => Promise<T>): Promise<T> {
    const nested = this.context.getStore()
    if (nested?.active) {
      if (kind === "write") nested.writes = true
      return work()
    }
    if (this.closing) return Promise.reject(new Error("The local Moyai store is closed."))
    const result = this.queue.then(async () => {
      if (!this.initialized) throw new Error("The local Moyai store is not initialized.")
      if (this.failure) throw this.failure
      const transaction: Transaction = { active: true, writes: kind === "write", committed: [] }
      const value = await this.context.run(transaction, async () => {
        try {
          const result = await work()
          if (transaction.writes) {
            try { this.commit() } catch (error) {
              this.failure = new Error("Could not save local Moyai data. Stop Moyai and check the data directory before restarting.", { cause: error })
              throw this.failure
            }
          }
          return result
        } catch (error) {
          if (transaction.writes) this.restore(unpack(this.saved.body, name => this.saved.blobs.get(name)!))
          throw error
        } finally { transaction.active = false }
      })
      for (const callback of transaction.committed) callback()
      return value
    })
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private commit() {
    if (JSON.parse(readFileSync(join(this.lockPath, this.ownerFile()), "utf8")).token !== this.token) throw new Error("The local workspace lock changed.")
    const next = pack(this.snapshot())
    // Files land before the records that name them, so a crash between the two leaves only unused files.
    const added = [...next.blobs].filter(([name]) => !this.saved.blobs.has(name))
    if (added.length) {
      mkdirSync(this.blobDir, { recursive: true, mode: 0o700 })
      for (const [name, bytes] of added) this.replaceFile(join(this.blobDir, name), [bytes])
      syncDirectory(this.blobDir)
    }
    this.replaceFile(this.path, [magic, digest(next.body), next.body])
    syncDirectory(dirname(this.path))
    const removed = [...this.saved.blobs.keys()].filter(name => !next.blobs.has(name))
    this.saved = next
    for (const name of removed) this.removeBlob(name)
  }

  private replaceFile(path: string, parts: Buffer[]) {
    const temporary = `${path}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      for (const part of parts) writeFileSync(fd, part)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temporary, path)
    } finally {
      if (fd !== undefined) closeSync(fd)
      rmSync(temporary, { force: true })
    }
  }

  private readBlob(name: string) {
    const fd = openSync(join(this.blobDir, name), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const bytes = readFileSync(fd)
      if (blobName(bytes) !== name) throw new Error("A saved file is damaged.")
      return bytes
    } finally { closeSync(fd) }
  }

  // The records no longer name this file, so failing to remove it loses nothing. The next start tries again.
  private removeBlob(name: string) {
    try { unlinkSync(join(this.blobDir, name)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("An unused local file was not removed:", name, error)
    }
  }

  private sweepBlobs() {
    let files: string[]
    try { files = readdirSync(this.blobDir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    for (const name of files) if (!this.saved.blobs.has(name)) this.removeBlob(name)
  }

  override async close() {
    if (this.closing) { await this.queue; return }
    this.closing = true
    await this.queue
    try { await super.close() } finally { this.releaseLock() }
  }
}
