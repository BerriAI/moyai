export interface SpeechModels {
  /** A realtime model that listens and speaks, for Talk. */
  talk?: string
  /** A speech-to-text model, for dictation. */
  dictation?: string
}

// The version is in the model's own name, so a provider prefix must not decide which one is newest.
const bare = (id: string) => id.slice(id.lastIndexOf("/") + 1)
const newest = (ids: string[]) => [...ids].sort((a, b) =>
  bare(b).localeCompare(bare(a), "en", { numeric: true }) || b.localeCompare(a, "en", { numeric: true }))[0]

/**
 * Picks the speech models from what the gateway lists, so nobody configures them.
 * Dated snapshots, previews and the small or special-purpose variants lose to the plain name.
 */
export function pickSpeechModels(ids: string[]): SpeechModels {
  const named = (pattern: RegExp) => newest(ids.filter(id => pattern.test(id)))
  return {
    talk: named(/(?:^|\/)gpt-realtime(?:-\d+(?:\.\d+)?)?$/) ?? named(/(?:^|\/)gpt-realtime-\d{4}-\d{2}-\d{2}$/),
    dictation: named(/(?:^|\/)gpt-4o-mini-transcribe$/) ?? named(/(?:^|\/)gpt-4o-transcribe$/)
      ?? named(/(?:^|\/)gpt-transcribe$/) ?? named(/(?:^|\/)whisper-1$/),
  }
}
