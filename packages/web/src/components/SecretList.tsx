import React from "react"
import { Button } from "@/components/ui/button"
import { personalSecretNamesLoader, savePersonalSecret } from "../personalSecrets"
import { SaveButton, SettingRow, SettingsGroup } from "./ManagementUI"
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
    {names.length > 0 && <SettingsGroup>
      {names.map(name => <SettingRow key={name} label={<code>{name}</code>}>
        <Button type="button" variant="outline" size="sm" aria-label={`Remove ${name}`} disabled={busy} onClick={() => void save(name, null)}>Remove</Button>
      </SettingRow>)}
    </SettingsGroup>}
    <form onSubmit={event => {
      event.preventDefault()
      const form = event.currentTarget
      const data = new FormData(form)
      void save(String(data.get("name")), String(data.get("value")), () => form.reset())
    }}>
      <SettingsGroup footer={<SaveButton busy={busy} />}>
        <SettingRow label="Name" description="Capital letters, digits and underscores, starting with a letter.">
          {ids => <input {...ids} className="management-input" name="name" required pattern="[A-Z][A-Z0-9_]{0,63}" maxLength={64} autoComplete="off" disabled={busy} />}
        </SettingRow>
        <SettingRow label="Value">
          {ids => <input {...ids} className="management-input" name="value" required type="password" maxLength={8192} autoComplete="new-password" disabled={busy} />}
        </SettingRow>
      </SettingsGroup>
    </form>
  </>
}
