import React from "react"
import type { Mention } from "@moyai/shared"
import type { MessageDraft } from "./Mention"

export type DraftUpload = { key: string; file: File; loaded?: number; uploadId?: string; error?: string }

/** A message shown in the conversation from the tap on Send, before the server has recorded it. */
export interface PendingSend {
  key: string
  text: string
  mentions: Mention[]
  at: string
  /** The newest message from the person that the conversation held at the tap. The recorded message comes after it. */
  after: number
  /** The run the server started or steered for it, once it has answered. */
  runId?: string
}

const emptyMessage: MessageDraft = { text: "", mentions: [] }
const emptyFiles = { files: [] as DraftUpload[], fileError: "", operationKey: "" }
const emptyDraft = { message: emptyMessage, ...emptyFiles, submitting: false, error: "", sends: [] as readonly PendingSend[] }
export type ComposerDraftState = typeof emptyDraft

/** One session's unsent message. It outlives the session's view, so leaving neither erases it nor stops its send. */
export class ComposerDraft {
  private state = emptyDraft
  private readonly listeners = new Set<() => void>()
  /** Uploads in flight, by file key. */
  readonly requests = new Map<string, XMLHttpRequest>()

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

  /** Shows a message as sent and empties the composer of the words that were tapped to send. Words written since, while
      its files uploaded, stay. What it returns undoes both if the send fails: the message leaves the conversation,
      and its words and files go back in front of anything written since. */
  send(send: PendingSend, tapped: string) {
    const { message, files, fileError, operationKey } = this.state
    const emptied = message.text === tapped
    this.update(held => ({ ...emptyFiles, ...(emptied && { message: emptyMessage }), sends: [...held.sends, send] }))
    return () => {
      const typed = this.state.message
      const restored = !emptied ? typed : !typed.text ? message : {
        text: `${message.text}\n${typed.text}`,
        mentions: [...message.mentions, ...typed.mentions.map(item => ({ ...item, start: item.start + message.text.length + 1 }))],
        // The message that was tapped held no teammates: one that names them is never sent this way.
        ...(typed.people && { people: typed.people.map(item => ({ ...item, start: item.start + message.text.length + 1 })) }),
      }
      this.update(held => ({
        sends: held.sends.filter(item => item.key !== send.key), message: restored,
        files: [...files, ...held.files], fileError: held.fileError || fileError, operationKey: held.operationKey || operationKey,
      }))
    }
  }

  /** The server answered a send. With the run it names, the recorded message can be told apart from any other. Without
      one there is nothing to wait for, so the message shown in its place leaves. */
  settle(key: string, runId?: string) {
    this.update(held => ({
      sends: runId ? held.sends.map(item => item.key === key ? { ...item, runId } : item) : held.sends.filter(item => item.key !== key),
    }))
  }

  /** Stopping an upload also cancels the send waiting for it. */
  stop() {
    for (const request of this.requests.values()) request.abort()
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
