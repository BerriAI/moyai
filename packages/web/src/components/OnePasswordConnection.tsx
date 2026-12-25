import React from "react"
import { Check, ChevronDown, ExternalLink, LockKeyhole } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage, useLoad } from "./ManagementUI"
import { OnePasswordLogo } from "./OnePasswordLogo"

const serviceAccountGuide = "https://developer.1password.com/docs/service-accounts/get-started/"

export function OnePasswordConnection() {
  const { data, setData, error, refresh } = useLoad(api.onePassword)
  const [dialog, setDialog] = React.useState<"connect" | "replace" | "disconnect" | null>(null)
  const [failure, setFailure] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const actionButton = React.useRef<HTMLButtonElement>(null)
  const tokenField = React.useRef<HTMLInputElement>(null)
  const vaults = data?.vaults ?? []
  const connected = vaults.length > 0
  const disconnecting = dialog === "disconnect"
  const replacing = dialog === "replace"
  const submitLabel = disconnecting ? "Disconnect" : replacing ? "Replace token" : "Connect vaults"

  function close() {
    setFailure("")
    setDialog(null)
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const token = disconnecting ? null : String(new FormData(event.currentTarget).get("token")).trim()
    setBusy(true)
    setFailure("")
    try {
      setData(await api.changeOnePassword(token))
      close()
    } catch (err) {
      setFailure(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <div className="onepassword-connection">
    <header className="onepassword-hero">
      <span className="onepassword-mark"><OnePasswordLogo size={28} /></span>
      <div>
        <p className="onepassword-kicker">Secrets manager</p>
        <h1>1Password</h1>
        <p>Let workspace members use items from shared 1Password vaults in their Moyai sessions.</p>
      </div>
    </header>
    {error ? <ErrorNotice>{error} <Button variant="outline" size="sm" onClick={refresh}>Retry</Button></ErrorNotice>
      : !data ? <p className="management-muted loading-hint" role="status">Checking connection…</p>
      : <section className="onepassword-card" aria-labelledby="onepassword-vaults-heading">
        <div className="onepassword-card-header">
          <div>
            <h2 id="onepassword-vaults-heading">{connected ? "Shared vaults" : "Connect shared vaults"}</h2>
            <p>{connected ? "The service account has access to these vaults."
              : "Create a service account with read-only access to the vaults you want to share."}</p>
          </div>
          <span className={`onepassword-status management-status${connected ? " active" : ""}`} role="status">
            {connected && <Check size={14} aria-hidden="true" />}
            {connected ? "Connected" : "Not connected"}
          </span>
        </div>
        {connected ? <>
          <ul className="onepassword-vaults" aria-label="Connected vaults">
            {vaults.map((vault, index) => <li key={`${vault}:${index}`}><LockKeyhole size={16} aria-hidden="true" />{vault}</li>)}
          </ul>
          <p className="onepassword-host-help">To keep an API key from the agent, add a text field named <code>moyai_host</code> to its item, with a value such as <code>api.example.com</code>. Moyai then sends the item’s values only to that host.</p>
          <div className="onepassword-actions">
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild><Button ref={actionButton} variant="outline">Manage connection <ChevronDown /></Button></DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="menu settings-menu" align="start" sideOffset={4}
                  onCloseAutoFocus={event => { if (dialog) event.preventDefault() }}>
                  <DropdownMenu.Item className="settings-menu-item" onSelect={() => setDialog("replace")}>Replace token</DropdownMenu.Item>
                  <DropdownMenu.Separator className="settings-menu-separator" />
                  <DropdownMenu.Item className="settings-menu-item settings-menu-danger" onSelect={() => setDialog("disconnect")}>Disconnect</DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </> : <div className="onepassword-actions">
          <Button ref={actionButton} onClick={() => setDialog("connect")}>Connect 1Password</Button>
          <Button asChild variant="ghost"><a href={serviceAccountGuide} target="_blank" rel="noreferrer">Service account guide <ExternalLink /></a></Button>
        </div>}
      </section>}
    {dialog && <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }}
      onOpenAutoFocus={event => { if (tokenField.current) { event.preventDefault(); tokenField.current.focus() } }}
      onCloseAutoFocus={event => { event.preventDefault(); actionButton.current?.focus() }}
      title={disconnecting ? "Disconnect 1Password?" : replacing ? "Replace service account token" : "Connect 1Password"}
      description={disconnecting ? "Workspace members will no longer be able to access these vaults in their sessions."
        : "Paste a token for a service account with read-only access to the vaults you want to share."}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={close}>Cancel</Button>
        <Button variant={disconnecting ? "destructive" : "default"} type="submit" form="onepassword-connection" disabled={busy}>
          {busy ? disconnecting ? "Disconnecting…" : "Verifying…" : submitLabel}
        </Button>
      </>}>
      <form id="onepassword-connection" className="management-form" onSubmit={submit}>
        {!disconnecting && <Field label="Service account token" hint="Moyai verifies and encrypts the token before saving it.">
          <input ref={tokenField} className="management-input" name="token" type="password" required maxLength={12000} autoComplete="new-password" disabled={busy} />
        </Field>}
        {failure && <ErrorNotice>{failure}</ErrorNotice>}
      </form>
    </ManagementDialog>}
  </div>
}
