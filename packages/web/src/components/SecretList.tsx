import React from "react"
import { Button } from "@/components/ui/button"
import { personalSecretNamesLoader, savePersonalSecret } from "../personalSecrets"
import { Field } from "./ManagementUI"
import "./settings.css"

/** Saved secret names with a form to add or replace one. Pass functions that keep the same identity. */
export function SecretList({ load, change }: {
  load: () => Promise<{ names: string[] }>
  change: (name: string, value: string | null) => Promise<unknown>
}) {
  const [names, setNames] = React.useState<string[]>([])
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [loader] = React.useState(() => personalSecretNamesLoader(load, setNames, () => {
    setError("Could not load secrets.")
  }))
  React.useEffect(() => {
    void loader.reload()
    return loader.invalidate
  }, [loader])
  async function save(name: string, value: string | null, reset?: () => void) {
    setError("")
    setBusy(true)
    try {
      await savePersonalSecret(change, name, value, reset, loader.reload)
    } catch {
      setError("Could not update the secret.")
    } finally {
      setBusy(false)
    }
  }
  return <>
    {error && <p role="alert">{error}</p>}
    {names.length > 0 && <div className="settings-card"><table className="settings-table">
      <thead><tr><th>Name</th><th>Action</th></tr></thead>
      <tbody>{names.map(name => <tr key={name}><td><code>{name}</code></td><td>
        <Button type="button" variant="outline" aria-label={`Remove ${name}`} disabled={busy} onClick={() => void save(name, null)}>Remove</Button>
      </td></tr>)}</tbody>
    </table></div>}
    <form className="settings-card" onSubmit={event => {
      event.preventDefault()
      const form = event.currentTarget
      const data = new FormData(form)
      void save(String(data.get("name")), String(data.get("value")), () => form.reset())
    }}>
      <Field label="Name" hint="Capital letters, digits and underscores, starting with a letter."><input name="name" required pattern="[A-Z][A-Z0-9_]{0,63}" maxLength={64} autoComplete="off" disabled={busy} /></Field>
      <Field label="Value"><input name="value" required type="password" maxLength={8192} autoComplete="new-password" disabled={busy} /></Field>
      <footer className="settings-card-footer"><Button type="submit" disabled={busy}>Save secret</Button></footer>
    </form>
  </>
}
