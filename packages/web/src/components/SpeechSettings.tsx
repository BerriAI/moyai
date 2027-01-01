import React from "react"
import { Button } from "@/components/ui/button"
import { api, type SpeechSettingsView } from "../v2-api"
import { ErrorNotice, Field, PanelHeader, errorMessage } from "./ManagementUI"

/** Which gateway models voice and dictation use. Blank means the one Moyai finds on the gateway, so most deployments never open this. */
export function SpeechSettings({ revision }: {
  /** Changes when the gateway connection is saved, since another gateway serves other models. */
  revision: number
}) {
  const [data, setData] = React.useState<SpeechSettingsView>()
  const [error, setError] = React.useState("")
  const [draft, setDraft] = React.useState<{ talkModel?: string; dictationModel?: string }>({})
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  // The newest request decides what the card shows, so a slow reload cannot undo a save.
  const newest = React.useRef(0)
  const show = async (request: Promise<SpeechSettingsView>) => {
    const id = ++newest.current
    const next = await request
    if (id === newest.current) setData(next)
  }
  // Loads the card, and loads it again after a gateway save. What is being typed stays, and a save in flight goes first.
  const loaded = React.useRef<number>(undefined)
  React.useEffect(() => {
    if (busy || loaded.current === revision) return
    loaded.current = revision
    show(api.speechSettings()).then(() => setError(""), err => setError(errorMessage(err)))
  }, [busy, revision])

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!data) return
    setBusy(true)
    setSaveError("")
    setSaved(false)
    try {
      await show(api.saveSpeechSettings({
        talkModel: (draft.talkModel ?? data.talkModel ?? "").trim() || null,
        dictationModel: (draft.dictationModel ?? data.dictationModel ?? "").trim() || null,
      }))
      setDraft({})
      setSaved(true)
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const update = (next: typeof draft) => {
    setDraft(current => ({ ...current, ...next }))
    setSaved(false)
  }
  const hint = (found: string | null, example: string) => found
    ? `Leave blank to use ${found}, found on your gateway.`
    : `None found on your gateway. Add one there, such as ${example}, or name one it serves.`

  return <section className="settings-section">
    <PanelHeader as="h2" title="Voice and dictation"
      description="People can talk with a session and dictate messages when your AI gateway serves a realtime model and a speech-to-text model. Moyai finds them on its own. Name a model here only to use a different one." />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading voice settings…</p>}
    {data && <form className="settings-card" onSubmit={save}>
      <div className="settings-form-grid">
        <Field label="Voice model" hint={hint(data.found.talk, "openai/gpt-realtime")}>
          <input className="management-input" value={draft.talkModel ?? data.talkModel ?? ""} disabled={busy} maxLength={512}
            placeholder={data.found.talk ?? "openai/gpt-realtime"} onChange={event => update({ talkModel: event.target.value })} />
        </Field>
        <Field label="Dictation model" hint={hint(data.found.dictation, "openai/gpt-4o-mini-transcribe")}>
          <input className="management-input" value={draft.dictationModel ?? data.dictationModel ?? ""} disabled={busy} maxLength={512}
            placeholder={data.found.dictation ?? "openai/gpt-4o-mini-transcribe"} onChange={event => update({ dictationModel: event.target.value })} />
        </Field>
      </div>
      <footer className="settings-card-footer">
        {saved && <span className="management-muted" role="status">Voice settings saved.</span>}
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save voice settings"}</Button>
      </footer>
    </form>}
  </section>
}
