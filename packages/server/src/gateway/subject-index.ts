import type { AuthUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"

/** Seals and opens values under a purpose-bound key. Both login providers implement this. */
export interface GrantBox {
  seal(purpose: string, value: object): string
  open<T>(purpose: string, sealed?: string | null): T | null
}

/**
 * Remembers the newest team-scoped account per person. Account ids hash the
 * team, so a sign-in under a new team lands on a new account; this index lets
 * a workspace link parked under the older account find the one that works.
 * Rows live in the grant store under their own key prefix and hold only an
 * account id, never credentials.
 */
export class SubjectIndex {
  constructor(private readonly store: Store, private readonly box: GrantBox) {}

  private key(subject: string) {
    return `subject-link:${subject}`
  }

  /** Records this account as the subject's newest sign-in. */
  async save(user: AuthUser): Promise<void> {
    if (!user.subject) return
    const key = this.key(user.subject)
    await this.store.updateGatewayGrant(key, async () => this.box.seal(key, { userId: user.id }))
  }

  /** The subject's newest account id, if one was recorded. */
  async resolve(subject: string): Promise<string | undefined> {
    if (!subject) return
    const key = this.key(subject)
    return this.box.open<{ userId: string }>(key, await this.store.getGatewayGrant(key))?.userId ?? undefined
  }
}
