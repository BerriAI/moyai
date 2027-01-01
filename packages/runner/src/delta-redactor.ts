const REDACTED = "[REDACTED]"

/**
 * Redacts secrets from text that arrives in pieces. Each stream event is
 * redacted on its own, so a secret split across two deltas would pass through.
 * This holds back only the tail that could still grow into a secret, so normal
 * text streams without delay.
 */
export class DeltaRedactor {
  private held = ""

  /** `secrets` is read on every call, so values added mid-turn are covered. */
  constructor(private readonly secrets: readonly string[]) {}

  /** Returns the redacted text that is safe to send now. */
  push(text: string): string {
    this.held += text
    const held = this.held
    let cut = held.length
    for (const secret of this.secrets) {
      // The longest tail that is the start of this secret.
      for (let size = Math.min(secret.length - 1, held.length); size > 0; size--) {
        if (held.endsWith(secret.slice(0, size))) {
          cut = Math.min(cut, held.length - size)
          break
        }
      }
    }
    // Never cut through a complete secret, or neither half would be redacted.
    for (let moved = true; moved;) {
      moved = false
      for (const secret of this.secrets) {
        if (!secret) continue
        for (let at = held.indexOf(secret); at >= 0 && at < cut; at = held.indexOf(secret, at + 1)) {
          if (at + secret.length > cut) {
            cut = at
            moved = true
          }
        }
      }
    }
    this.held = held.slice(cut)
    return this.redact(held.slice(0, cut))
  }

  /** Returns what is still held. Call when the text segment ends. */
  flush(): string {
    const text = this.redact(this.held)
    this.held = ""
    return text
  }

  private redact(text: string): string {
    for (const secret of this.secrets) if (secret) text = text.replaceAll(secret, REDACTED)
    return text
  }
}
