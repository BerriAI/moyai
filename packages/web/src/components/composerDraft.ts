import React from "react"
import type { MessageDraft } from "./Mention"

export type DraftUpload = { key: string; file: File; loaded?: number; uploadId?: string; uploadedAt?: number; error?: string }

const emptyMessage: MessageDraft = { text: "", mentions: [] }
const emptyFiles = { files: [] as DraftUpload[], fileError: "", operationKey: "" }
const emptyDraft = { message: emptyMessage, ...emptyFiles, submitting: false, error: "" }
export type ComposerDraftState = typeof emptyDraft

/** One session's unsent message. It outlives the session's view, so leaving neither erases it nor stops its send. */
export class ComposerDraft {
  private state = emptyDraft
  private readonly listeners = new Set<() => void>()
  /** Uploads in flight, by file key. A send waits on `done`, which resolves to the upload's id, or to nothing if it failed. */
  readonly transfers = new Map<string, { request: XMLHttpRequest; done: Promise<string | undefined> }>()

  get = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  update = (change: (held: ComposerDraftState) => Partial<ComposerDraftState>) => {
    this.state = { ...this.state, ...change(this.state) }
    for (const listener of this.listeners) listener()
  }
  setMessage = (message: MessageDraft) => this.update(() => ({ message }))

  /** Empty the composer after a send, keeping anything typed while it was in flight. */
  sent(text: string) {
    this.update(held => ({ ...emptyFiles, message: held.message.text === text ? emptyMessage : held.message }))
  }

  /** Stopping an upload also cancels the send waiting for it. */
  stop() {
    for (const { request } of this.transfers.values()) request.abort()
  }
}

/** The signed-in person's drafts, one per session and one for the new-session page. Signing out drops them. */
export function useComposerDrafts() {
  const [drafts] = React.useState(() => new Map<string | null, ComposerDraft>())
  React.useEffect(() => () => {
    for (const draft of drafts.values()) draft.stop()
  }, [drafts])
  return {
    open(sessionId: string | null) {
      let draft = drafts.get(sessionId)
      if (!draft) drafts.set(sessionId, draft = new ComposerDraft())
      return draft
    },
    /** Let go of a deleted session's draft and files. */
    drop(sessionId: string) {
      drafts.get(sessionId)?.stop()
      drafts.delete(sessionId)
    },
  }
}
