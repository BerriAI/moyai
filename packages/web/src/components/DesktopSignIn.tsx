import React from "react"
import type { DesktopSignInRequest } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { clearDesktopRequest } from "../desktop"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

/** Shown in the system browser, where the person is already signed in, to pass that sign-in to the desktop app. */
export function DesktopSignIn({ request, account, onDone }: {
  request: DesktopSignInRequest; account?: string; onDone: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  async function approve() {
    setBusy(true)
    setError("")
    try {
      const { url } = await api.desktopSignIn(request)
      clearDesktopRequest()
      location.replace(url)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return <main className="center">
    <section className="login">
      <MoyaiBrand />
      <div className="login-heading">
        <h1>Sign in to the desktop app?</h1>
        {account && <p className="muted">{account}</p>}
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <p>Continue only if you just chose to sign in from the Moyai app on this computer.</p>
      <div className="slack-confirm-actions">
        <Button variant="ghost" disabled={busy} onClick={() => { clearDesktopRequest(); onDone() }}>Cancel</Button>
        <Button disabled={busy} onClick={() => void approve()}>{busy ? "Signing in…" : "Continue"}</Button>
      </div>
    </section>
  </main>
}
