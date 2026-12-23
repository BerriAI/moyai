import type { SessionProfile, SessionProfiles } from "@moyai/shared"
import { findDirectoryUser } from "./auth/accounts.js"
import type { DirectoryUser, Store } from "./db/store.js"
import type { SecretBox } from "./workspace/messages.js"

const legacyPrefix = "slack:profiles:"
const profilesKey = (userId: string) => `user:profiles:${userId}`
const directoryProfilesKey = (userId: string) => `user:directory-profiles:${userId}`

interface DirectoryProfiles {
  profiles: SessionProfiles
  imported: string[]
}

export class ProfileStore {
  constructor(private readonly store: Store, private readonly box: SecretBox) {}

  async all(userId: string): Promise<SessionProfiles> {
    const owner = await findDirectoryUser(this.store, userId)
    if (owner) return this.updateDirectory(owner, profiles => ({ result: profiles, changed: false }))
    const key = profilesKey(userId)
    const saved = await this.store.getGatewayGrant(key)
    if (saved !== null) return this.box.open<SessionProfiles>(key, saved) ?? {}
    return this.updateUnlinked(userId, profiles => ({ result: profiles, changed: false }))
  }

  async get(userId: string, name: string): Promise<SessionProfile | undefined> {
    const profiles = await this.all(userId)
    return Object.hasOwn(profiles, name) ? profiles[name] : undefined
  }

  async save(userId: string, name: string, profile: SessionProfile) {
    return this.update(userId, profiles => {
      profiles[name] = profile
      return { result: profiles, changed: true }
    })
  }

  /** Saves only an unused name, checked in the same update as the write. */
  async create(userId: string, name: string, profile: SessionProfile) {
    return this.update(userId, profiles => {
      if (Object.hasOwn(profiles, name)) return { result: undefined, changed: false }
      profiles[name] = profile
      return { result: profiles, changed: true }
    })
  }

  async remove(userId: string, name: string) {
    return this.update(userId, profiles => {
      if (!Object.hasOwn(profiles, name)) return { result: undefined, changed: false }
      delete profiles[name]
      return { result: profiles, changed: true }
    })
  }

  private async update<T>(userId: string, edit: (profiles: SessionProfiles) => { result: T; changed: boolean }): Promise<T> {
    const owner = await findDirectoryUser(this.store, userId)
    return owner ? this.updateDirectory(owner, edit) : this.updateUnlinked(userId, edit)
  }

  private async updateDirectory<T>(owner: DirectoryUser, edit: (profiles: SessionProfiles) => { result: T; changed: boolean }): Promise<T> {
    const key = directoryProfilesKey(owner.id)
    const ids = [owner.id, ...owner.grantIds.filter(id => id !== owner.id)]
    let result!: T
    await this.store.updateGatewayGrant(key, async (raw, store) => {
      const { profiles, imported } = this.box.open<DirectoryProfiles>(key, raw) ?? { profiles: {}, imported: [] }
      const pending = ids.filter(id => !imported.includes(id))
      for (const id of pending) {
        const previous = await this.profilesBeforeLink(store, owner.id, id)
        for (const [name, profile] of Object.entries(previous)) {
          if (!Object.hasOwn(profiles, name)) profiles[name] = profile
        }
      }
      const outcome = edit(profiles)
      result = outcome.result
      return outcome.changed || pending.length ? this.box.seal(key, { profiles, imported: [...imported, ...pending] }) : raw
    })
    return result
  }

  private async profilesBeforeLink(store: Store, ownerId: string, id: string): Promise<SessionProfiles> {
    if (id !== ownerId) {
      const key = directoryProfilesKey(id)
      const directoryProfiles = this.box.open<DirectoryProfiles>(key, await store.getGatewayGrant(key))
      if (directoryProfiles) return directoryProfiles.profiles
    }
    const key = profilesKey(id)
    const saved = await store.getGatewayGrant(key)
    return saved === null ? this.legacyProfiles(store, id) : this.box.open<SessionProfiles>(key, saved) ?? {}
  }

  private async updateUnlinked<T>(userId: string, edit: (profiles: SessionProfiles) => { result: T; changed: boolean }): Promise<T> {
    const key = profilesKey(userId)
    let outcome!: { result: T; changed: boolean }
    await this.store.updateGatewayGrant(key, async (raw, store) => {
      const migrated = raw === null ? await this.legacyProfiles(store, userId) : undefined
      const needsMigration = migrated !== undefined && Object.keys(migrated).length > 0
      const profiles = migrated ?? this.box.open<SessionProfiles>(key, raw) ?? {}
      outcome = edit(profiles)
      return outcome.changed || needsMigration ? this.box.seal(key, profiles) : raw
    })
    return outcome.result
  }

  private async legacyProfiles(store: Store, userId: string): Promise<SessionProfiles> {
    const suffix = `:${userId}`
    const grants = await store.listGatewayGrants(legacyPrefix, suffix)
    const profiles: SessionProfiles = {}
    for (const { key, encrypted } of grants.sort((a, b) => a.key.localeCompare(b.key))) {
      if (key.slice(legacyPrefix.length, -suffix.length).includes(":")) continue
      const saved = this.box.open<SessionProfiles>(key, encrypted)
      for (const [name, profile] of Object.entries(saved ?? {})) {
        if (!Object.hasOwn(profiles, name)) profiles[name] = profile
      }
    }
    return profiles
  }
}
