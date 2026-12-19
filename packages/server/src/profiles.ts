import { profileLimit, type SessionProfile, type SessionProfiles } from "@moyai/shared"
import type { Store } from "./db/store.js"
import type { SecretBox } from "./workspace/messages.js"

const legacyPrefix = "slack:profiles:"
const profilesKey = (userId: string) => `user:profiles:${userId}`

export class ProfileStore {
  constructor(private readonly store: Store, private readonly box: SecretBox) {}

  async all(userId: string): Promise<SessionProfiles> {
    const key = profilesKey(userId)
    const saved = await this.store.getGatewayGrant(key)
    if (saved !== null) return this.box.open<SessionProfiles>(key, saved) ?? {}
    return this.update(userId, profiles => ({ result: profiles, changed: false }))
  }

  async get(userId: string, name: string): Promise<SessionProfile | undefined> {
    const profiles = await this.all(userId)
    return Object.hasOwn(profiles, name) ? profiles[name] : undefined
  }

  async save(userId: string, name: string, profile: SessionProfile) {
    return this.update(userId, profiles => {
      if (!Object.hasOwn(profiles, name) && Object.keys(profiles).length >= profileLimit) {
        return { result: undefined, changed: false }
      }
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
