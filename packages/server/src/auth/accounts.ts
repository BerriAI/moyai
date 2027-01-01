import { createHash, createHmac, hkdfSync, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"
import type { MoyaiUser, TeamView, UserRole } from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { DirectoryUser, Store, UserPatch } from "../db/store.js"
import { SESSION_SECONDS } from "../gateway/login.js"
import { teamAlias } from "../team-aliases.js"
import { isUserScopedAuth, type AuthUser } from "./auth.js"
import { resolveRolePermissions } from "./roles.js"
import { assignTeam, expireGroups, groupsKey } from "./saved-groups.js"

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: object) => Promise<Buffer>
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const KEY_LENGTH = 64
export const personalKey = (id: string) => "personal-gateway:" + id
export const MIN_PASSWORD_LENGTH = 12
export const SSO_SETTING_KEY = "sso"

interface SsoAvailability {
  signInAvailable(store: Store): Promise<boolean>
}

function isActiveAdmin(user: DirectoryUser): boolean {
  return user.role === "admin" && !user.disabled
}

export class AccountError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await scryptAsync(password, salt, KEY_LENGTH, SCRYPT)
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), hash.toString("base64url")].join("$")
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = encoded.split("$")
  if (scheme !== "scrypt" || !salt || !hash) return false
  const expected = Buffer.from(hash, "base64url")
  const actual = await scryptAsync(password, Buffer.from(salt, "base64url"), expected.length,
    { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem })
  return timingSafeEqual(actual, expected)
}

export function publicUser(user: DirectoryUser): MoyaiUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    teamId: user.teamId,
    signIn: user.passwordHash ? "password" : "sso",
    disabled: user.disabled,
    createdAt: user.createdAt,
    lastSignInAt: user.lastSignInAt,
  }
}

interface AccountSession { userId: string; epoch: number; expires: number }

export interface NewUser { email: string; name: string; role: UserRole; teamId: string | null; password: string }
export interface UserChange { name?: string; role?: UserRole; teamId?: string | null; disabled?: boolean; password?: string }

/** The user directory: roles, teams and password accounts. Identity providers only add members. */
export function directoryId(identity: AuthUser): string {
  return identity.subject ?? identity.id
}

/** MCP client approvals are stored under this prefix, then the person who gave them, then the approval's own ID. */
export const MCP_APPROVALS = "mcp-oauth:"
export const mcpOwner = (id: string) => createHash("sha256").update(id).digest("base64url")

export async function isActiveDirectoryUser(store: Store, id: string): Promise<boolean> {
  const user = await findDirectoryUser(store, id)
  return Boolean(user && !user.disabled)
}

/** The directory row for a person, by their row ID, their stable subject, or a team-scoped sign-in ID they hold. */
export async function findDirectoryUser(store: Store, id: string): Promise<DirectoryUser | null> {
  return (await store.getUser(id)) ?? store.findUserByGrant(id)
}

export class Accounts {
  readonly cookie: string
  private readonly key: Buffer
  private readonly secure: boolean
  private readonly decoy: Promise<string>

  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly sso?: SsoAvailability) {
    const secret = config.sessionSecret.trim()
    if (isUserScopedAuth(config) && (secret === DEFAULT_SESSION_SECRET || secret.length < 32)) {
      throw new Error("Moyai sign-in requires a random MOYAI_SESSION_SECRET with at least 32 characters.")
    }
    this.secure = config.publicUrl.startsWith("https:")
    this.cookie = this.secure ? "__Host-moyai_account" : "moyai_account"
    this.key = Buffer.from(hkdfSync("sha256", config.sessionSecret, "moyai-accounts-v1", "account-session", 32))
    this.decoy = hashPassword(randomUUID())
  }

  get cookieOptions() {
    return { path: "/", httpOnly: true, sameSite: "lax" as const, secure: this.secure, maxAge: SESSION_SECONDS }
  }

  /** With single sign-on ready and no admin yet, the first person to sign in becomes admin instead. */
  async setupRequired(): Promise<boolean> {
    if (this.config.localWorkspace) return false
    if (await this.store.hasActiveAdmin()) return false
    return !(this.config.authMode === "accounts" && await this.sso?.signInAvailable(this.store))
  }

  async setup(input: { name: string; email: string; password: string }): Promise<DirectoryUser> {
    if (!(await this.setupRequired())) throw new AccountError("Moyai is already set up. Sign in instead.", 409)
    const admin = await this.store.createFirstAdmin(await this.newUser({ ...input, role: "admin", teamId: null }))
    if (!admin) throw new AccountError("Moyai is already set up. Sign in instead.", 409)
    return admin
  }

  async claimAdmin(identity: AuthUser): Promise<DirectoryUser> {
    const admin = await this.store.createFirstAdmin({ ...this.member(identity), role: "admin" })
    if (!admin) throw new AccountError("Moyai is already set up.", 409)
    return admin
  }

  async signIn(email: string, password: string): Promise<DirectoryUser> {
    const user = await this.store.findSignInAccount(email.trim())
    const valid = await verifyPassword(password, user?.passwordHash ?? await this.decoy)
    if (!user || !valid) throw new AccountError("Incorrect email or password.", 401)
    if (user.disabled) throw new AccountError("Your Moyai account is disabled. Ask an admin to restore access.", 403)
    return (await this.store.updateUser(user.id, { lastSignInAt: new Date().toISOString() })) ?? user
  }

  issue(userId: string, epoch: number): string {
    const session: AccountSession = { userId, epoch, expires: Date.now() + SESSION_SECONDS * 1000 }
    const payload = Buffer.from(JSON.stringify(session)).toString("base64url")
    return `${payload}.${this.sign(payload)}`
  }

  async identify(token?: string): Promise<AuthUser | null> {
    const session = this.open(token)
    if (!session) return null
    const user = await this.store.getUser(session.userId)
    if (!user?.passwordHash || user.disabled || user.sessionEpoch !== session.epoch) return null
    return {
      id: user.id, email: user.email, name: user.name, role: user.role, teamId: user.teamId,
      permissions: await resolveRolePermissions(this.store, user.role),
    }
  }

  /** Applies the directory role to an identity from SSO, LiteLLM or a proxy, adding new people as members. */
  async resolve(identity: AuthUser): Promise<AuthUser> {
    const user = this.config.localWorkspace ? await this.localOwner(identity)
      : (await findDirectoryUser(this.store, directoryId(identity))) ?? await this.store.ensureUser(this.member(identity))
    if (user.disabled) throw new AccountError("Your Moyai account is disabled. Ask an admin to restore access.", 403)
    return { ...identity, role: user.role, permissions: await resolveRolePermissions(this.store, user.role) }
  }

  async recordSignIn(identity: AuthUser): Promise<void> {
    const found = this.config.localWorkspace ? await this.localOwner(identity)
      : (await findDirectoryUser(this.store, directoryId(identity))) ?? await this.provision(identity)
    const user = await this.reconcileDuplicate(found, identity)
    if (user.disabled) {
      await this.store.updateGatewayGrant(identity.id, async () => null)
      throw new AccountError("Your Moyai account is disabled. Ask an admin to restore access.", 403)
    }
    const subject = directoryId(identity)
    if (subject !== user.id && subject !== identity.id) {
      // A linked password account is found by the stable SSO subject, not only by team-scoped sign-ins.
      await this.store.updateUser(user.id, { addGrantId: subject })
    }
    const email = user.passwordHash ? user.email : await this.adoptableEmail(user, identity)
    await this.store.updateUser(user.id, {
      // A password account keeps its own email and name.
      ...(user.passwordHash ? {} : {
        email, name: identity.name,
        // The provider's email_verified claim describes identity.email; it says
        // nothing about an email this row kept instead of adopting.
        emailVerified: email.trim().toLowerCase() === identity.email.trim().toLowerCase()
          ? identity.emailVerified ?? false
          : user.emailVerified ?? false,
      }),
      // The identity provider assigns the team, but a missing team claim must not clear a password account's team.
      ...(!user.passwordHash || identity.teamId !== null ? { teamId: identity.teamId } : {}),
      lastSignInAt: new Date().toISOString(),
      addGrantId: identity.id,
    })
  }

  /**
   * An SSO row follows email changes at the identity provider, except that it never adopts a password
   * account's email: taking it would make the next sign-in merge the row into that account.
   */
  private async adoptableEmail(user: DirectoryUser, identity: AuthUser): Promise<string> {
    if (user.email.trim().toLowerCase() === identity.email.trim().toLowerCase()) return identity.email
    if (this.config.authMode === "accounts" && await this.store.findSignInAccount(identity.email)) return user.email
    return identity.email
  }

  /**
   * Merges an SSO-only duplicate row that an earlier Moyai created for a password account's email into that
   * account, so deployments that hit the duplicate-user bug heal on the person's next SSO sign-in. Only a
   * row that already carried the account's email is that bug: an email changed at the identity provider
   * must not absorb another person's account. A disabled password account still absorbs its duplicate so no
   * SSO session outlives the block, but the sign-in stays rejected; nothing is re-enabled by merging.
   */
  private async reconcileDuplicate(user: DirectoryUser, identity: AuthUser): Promise<DirectoryUser> {
    const email = identity.email.trim().toLowerCase()
    if (this.config.authMode !== "accounts" || user.passwordHash || user.disabled) return user
    if (!identity.emailVerified || !email || user.email.trim().toLowerCase() !== email) return user
    if (!(await this.store.findSignInAccount(identity.email))) return user
    const result = await this.store.withDirectoryLock(async (store): Promise<{ user: DirectoryUser; removed: DirectoryUser | null }> => {
      const duplicate = await store.getUser(user.id)
      const account = await store.findSignInAccount(identity.email)
      if (!account || !duplicate || account.id === duplicate.id) return { user: duplicate ?? account ?? user, removed: null }
      if (duplicate.disabled || duplicate.email.trim().toLowerCase() !== email) return { user: duplicate, removed: null }
      // Absorbing the duplicate into a disabled account must not remove the last active admin.
      if (account.disabled && duplicate.role === "admin"
          && !(await store.listUsers()).some(other => other.id !== duplicate.id && isActiveAdmin(other))) {
        return { user: account, removed: null }
      }
      // Keep admin when either enabled row held it, so removing the duplicate can never drop the last admin.
      let merged = account
      if (!account.disabled && duplicate.role === "admin" && account.role !== "admin") {
        merged = (await store.updateUser(account.id, { role: "admin" })) ?? merged
      }
      for (const grantId of new Set([duplicate.id, ...duplicate.grantIds, directoryId(identity)])) {
        if (grantId === account.id) continue
        merged = (await store.updateUser(account.id, { addGrantId: grantId })) ?? merged
      }
      await store.deleteUser(duplicate.id)
      await store.putSetting(groupsKey(duplicate.id), null)
      return { user: merged, removed: account.disabled ? duplicate : null }
    })
    // The duplicate's sessions must not outlive the disabled account it merged into.
    if (result.removed) await this.revokeGrants(result.removed)
    return result.user
  }

  async listUsers(): Promise<MoyaiUser[]> {
    return (await this.store.listUsers()).map(publicUser)
  }

  async team(teamId: string | null): Promise<TeamView> {
    if (!teamId) return { id: null, alias: null, members: [] }
    const users = await this.store.listUsers()
    return {
      id: teamId,
      alias: await teamAlias(this.store, teamId),
      members: users.filter(user => user.teamId === teamId).map(publicUser),
    }
  }

  async createUser(
    input: NewUser,
    /** Runs under the directory lock so caller authority and duplicate-email checks cannot race. */
    authorize?: (store: Store) => Promise<void> | void,
  ): Promise<MoyaiUser> {
    const user = await this.newUser(input)
    return publicUser(await this.store.withDirectoryLock(async store => {
      await authorize?.(store)
      return store.createUser(user)
    }))
  }

  async updateUser(
    id: string, change: UserChange,
    /** Runs under the directory lock with the stored user, so authority checks cannot race a role change. */
    authorize?: (current: DirectoryUser, store: Store) => Promise<void> | void,
  ): Promise<MoyaiUser> {
    const updated = await this.store.withDirectoryLock(store => this.applyChange(store, id, change, authorize))
    if (change.disabled) await this.revokeGrants(updated)
    return publicUser(updated)
  }

  private async applyChange(
    store: Store, id: string, change: UserChange, authorize?: (current: DirectoryUser, store: Store) => Promise<void> | void,
  ): Promise<DirectoryUser> {
    const current = await store.getUser(id)
    if (!current) throw new AccountError("User not found.", 404)
    await authorize?.(current, store)
    const removesAdmin = change.role !== undefined && change.role !== "admin"
    if (isActiveAdmin(current) && (removesAdmin || change.disabled === true)) await this.keepReachableAdmin(store, id)
    if (!current.passwordHash && (change.password !== undefined || change.teamId !== undefined)) {
      throw new AccountError("Your identity provider manages this person's team and sign-in.", 400)
    }
    const patch: UserPatch = {
      ...(change.name !== undefined ? { name: change.name } : {}),
      ...(change.role !== undefined ? { role: change.role } : {}),
      ...(change.teamId !== undefined ? { teamId: change.teamId } : {}),
      ...(change.disabled !== undefined ? { disabled: change.disabled } : {}),
      ...(change.password !== undefined ? { passwordHash: await hashPassword(change.password) } : {}),
      revokeSessions: change.disabled === true || change.password !== undefined,
    }
    const updated = await store.updateUser(id, patch)
    if (!updated) throw new AccountError("User not found.", 404)
    // The user editor sends the team with every save, so an unchanged one is not an assignment.
    if (change.teamId !== undefined && change.teamId !== current.teamId) await assignTeam(store, id, change.teamId)
    if (change.disabled) await expireGroups(store, id)
    return updated
  }

  async deleteUser(id: string, authorize?: (current: DirectoryUser, store: Store) => Promise<void> | void): Promise<void> {
    const removed = await this.store.withDirectoryLock(async store => {
      const current = await store.getUser(id)
      if (!current) throw new AccountError("User not found.", 404)
      await authorize?.(current, store)
      if (isActiveAdmin(current)) await this.keepReachableAdmin(store, id)
      if (!(await store.deleteUser(id))) throw new AccountError("User not found.", 404)
      await store.putSetting(groupsKey(id), null)
      return current
    })
    await this.revokeGrants(removed)
  }

  /** Whether a directory person may still use Moyai, for work that arrives without a browser session. Accepts a directory ID or a team-scoped sign-in ID. */
  async isActive(id: string): Promise<boolean> {
    return isActiveDirectoryUser(this.store, id)
  }

  /** SSO admins cannot sign in while single sign-on is off, so they do not count toward the last admin. */
  private async keepReachableAdmin(store: Store, leaving: string) {
    if (this.config.authMode !== "accounts") return
    const ssoOn = Boolean(await this.sso?.signInAvailable(store))
    const users = await store.listUsers()
    if (!users.some(user => user.id !== leaving && isActiveAdmin(user) && (user.passwordHash || ssoOn))) {
      throw new AccountError("Keep at least one admin who can sign in to Moyai.", 409)
    }
  }

  private async revokeGrants(user: DirectoryUser) {
    for (const grantId of new Set([user.id, personalKey(user.id), ...user.grantIds])) {
      await this.store.updateGatewayGrant(grantId, async () => null)
    }
    for (const { key } of await this.store.listGatewayGrants(`${MCP_APPROVALS}${mcpOwner(user.id)}:`)) {
      await this.store.updateGatewayGrant(key, async () => null)
    }
  }

  async updateProfile(id: string, name: string): Promise<MoyaiUser> {
    const current = await this.store.getUser(id)
    if (!current?.passwordHash) throw new AccountError("Your identity provider manages your profile.", 400)
    const updated = await this.store.updateUser(id, { name })
    if (!updated) throw new AccountError("User not found.", 404)
    return publicUser(updated)
  }

  /** Returns a new session token; other sessions of this account are signed out. */
  async changePassword(id: string, currentPassword: string, password: string): Promise<string> {
    const current = await this.store.getUser(id)
    if (!current?.passwordHash) throw new AccountError("Your identity provider manages your password.", 400)
    if (!(await verifyPassword(currentPassword, current.passwordHash))) {
      throw new AccountError("Your current password is incorrect.", 400)
    }
    const updated = await this.store.updateUser(id, { passwordHash: await hashPassword(password), revokeSessions: true })
    if (!updated) throw new AccountError("User not found.", 404)
    return this.issue(updated.id, updated.sessionEpoch)
  }

  async me(identity: AuthUser): Promise<MoyaiUser | null> {
    const user = await findDirectoryUser(this.store, directoryId(identity))
    return user ? publicUser(user) : null
  }

  private async newUser(input: NewUser): Promise<DirectoryUser> {
    return {
      id: `user-${randomUUID()}`,
      email: input.email.trim().toLowerCase(),
      name: input.name.trim(),
      role: input.role,
      teamId: input.teamId,
      passwordHash: await hashPassword(input.password),
      disabled: false,
      sessionEpoch: 0,
      grantIds: [],
      createdAt: new Date().toISOString(),
      lastSignInAt: null,
      emailVerified: true,
    }
  }

  /** A local workspace belongs to its first signed-in person, including an existing unclaimed account. */
  private localOwner(identity: AuthUser): Promise<DirectoryUser> {
    return this.store.withDirectoryLock(async store => {
      const user = await findDirectoryUser(store, directoryId(identity))
      // A returning identity must never re-enable a disabled account.
      if (user?.disabled || user?.role === "admin") return user
      return (await store.createFirstAdmin({ ...(user ?? this.member(identity)), role: "admin" }))
        ?? user ?? store.ensureUser(this.member(identity))
    })
  }

  /**
   * Adds someone signing in with SSO for the first time. When their vouched-for email belongs to a password
   * account, that account becomes theirs — same row, role and disabled state — instead of a duplicate user.
   * Otherwise they join as admin when no admin exists yet, and as a member.
   */
  private async provision(identity: AuthUser): Promise<DirectoryUser> {
    const member = this.member(identity)
    if (this.config.authMode !== "accounts") return this.store.ensureUser(member)
    if (identity.emailVerified && identity.email.trim()) {
      const account = await this.store.findSignInAccount(identity.email)
      if (account) return account
    }
    return (await this.store.createFirstAdmin({ ...member, role: "admin" })) ?? this.store.ensureUser(member)
  }

  private member(identity: AuthUser): DirectoryUser {
    return {
      id: directoryId(identity),
      email: identity.email,
      name: identity.name,
      emailVerified: identity.emailVerified ?? false,
      role: "member",
      teamId: identity.teamId,
      passwordHash: null,
      disabled: false,
      sessionEpoch: 0,
      grantIds: [],
      createdAt: new Date().toISOString(),
      lastSignInAt: null,
    }
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.key).update(payload).digest("base64url")
  }

  private open(token?: string): AccountSession | null {
    const [payload, signature] = token?.split(".") ?? []
    if (!payload || !signature) return null
    const expected = Buffer.from(this.sign(payload))
    const actual = Buffer.from(signature)
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
    try {
      const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as AccountSession
      return session.expires > Date.now() ? session : null
    } catch {
      return null
    }
  }
}
