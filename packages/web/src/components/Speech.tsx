import React from "react"
import { api } from "../v2-api"
import { keepSame } from "../sameData"
import "./speech.css"

/** What is known of this person's speech. `talkUsed` is false only once the server has said they never started a call. */
export interface Speech { talk?: boolean; dictation?: boolean; talkUsed?: boolean }

/** Whether this person's gateway has a voice to talk with and a model to take dictation. */
export function useSpeech(accountId?: string, revision = 0) {
  const [speech, setSpeech] = React.useState<Speech>({})
  const known = React.useRef(accountId)
  React.useEffect(() => {
    let current = true
    // A failed check keeps what was known, so a call that is up never loses its controls to a network blip.
    // Asked again on every return to the tab. The same answer must not redraw the page.
    const load = () => api.speech().then(found => { if (current) setSpeech(known => keepSame(known, found)) }, () => {})
    if (known.current !== accountId) setSpeech({})
    known.current = accountId
    void load()
    // A lookup that failed, or a gateway that gained a model since, is asked again when the person comes back to the tab.
    const retry = () => { if (document.visibilityState === "visible") void load() }
    document.addEventListener("visibilitychange", retry)
    return () => {
      current = false
      document.removeEventListener("visibilitychange", retry)
    }
  }, [accountId, revision])
  return speech
}

/** Said when someone reaches for speech their gateway cannot serve yet, so they know who can fix it and where. */
export function SpeechMissing({ kind, admin, onOpenSettings, onDismiss }: {
  kind: "talk" | "dictation"; admin?: boolean; onOpenSettings?: () => void; onDismiss: () => void
}) {
  const need = kind === "talk" ? "Voice needs a realtime model" : "Dictation needs a speech-to-text model"
  return <p className="composer-hint speech-missing" role="status">
    {need} on your AI gateway. {admin && onOpenSettings ? "Add one there, or name one in settings." : "Ask an admin to add one."}
    {admin && onOpenSettings && <button type="button" onClick={onOpenSettings}>Open settings</button>}
    <button type="button" onClick={onDismiss}>Dismiss</button>
  </p>
}
