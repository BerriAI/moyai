import type { Store } from "../db/store.js"
import type { SecretBox } from "./messages.js"

/** A saved harness × model pair the owner can re-apply in one command or tap. */
export interface SessionProfile {
  harnessId: string
  modelId: string
}

export const profileLimit = 10
export const profileNamePattern = /^[a-z0-9][a-z0-9_-]{0,23}$/

// Profiles belong to the linked Moyai account, not the sender, so they
// follow the owner across threads and survive a profile relink.
export class SessionProfiles {
  constructor(private readonly store: Store, private readonly box: SecretBox, private readonly provider: string) {}

  private key(installation: string, userId: string) {
    return `${this.provider}:profiles:${installation}:${userId}`
  }

  async all(installation: string, userId: string): Promise<Record<string, SessionProfile>> {
    const key = this.key(installation, userId)
    return this.box.open<Record<string, SessionProfile>>(key, await this.store.getGatewayGrant(key)) ?? {}
  }

  async get(installation: string, userId: string, name: string): Promise<SessionProfile | undefined> {
    const profiles = await this.all(installation, userId)
    return Object.hasOwn(profiles, name) ? profiles[name] : undefined
  }

  /** Returns a refusal message when the profile cannot be saved. */
  async save(installation: string, userId: string, name: string, profile: SessionProfile): Promise<string | undefined> {
    const key = this.key(installation, userId)
    let refusal: string | undefined
    await this.store.updateGatewayGrant(key, async raw => {
      const profiles = this.box.open<Record<string, SessionProfile>>(key, raw) ?? {}
      if (!Object.hasOwn(profiles, name) && Object.keys(profiles).length >= profileLimit) {
        refusal = `You already have ${profileLimit} profiles. Delete one first with \`/profile delete <name>\`.`
        return raw
      }
      profiles[name] = profile
      return this.box.seal(key, profiles)
    })
    return refusal
  }

  async remove(installation: string, userId: string, name: string): Promise<boolean> {
    const key = this.key(installation, userId)
    let removed = false
    await this.store.updateGatewayGrant(key, async raw => {
      const profiles = this.box.open<Record<string, SessionProfile>>(key, raw)
      if (!profiles || !Object.hasOwn(profiles, name)) return raw
      delete profiles[name]
      removed = true
      return Object.keys(profiles).length ? this.box.seal(key, profiles) : null
    })
    return removed
  }
}
