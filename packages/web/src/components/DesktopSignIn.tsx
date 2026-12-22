import React from "react"
import type { DesktopSignInRequest } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { clearDesktopRequest } from "../desktop"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

/** Shown in the system browser, where the person is already signed in, to pass that sign-in to the desktop or iOS app. */
export function DesktopSignIn({ request, expires, account, onDone }: {
  request: DesktopSignInRequest; expires: number; account?: string; onDone: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [expired, setExpired] = React.useState(false)

  React.useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, expires - Date.now()))
    return () => clearTimeout(timer)
  }, [expires])

  async function approve() {
    // Timers pause while a computer sleeps.
    if (Date.now() >= expires) return setExpired(true)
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
        <h1>Sign in to the Moyai app?</h1>
        {account && <p className="muted">{account}</p>}
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <p role={expired ? "alert" : undefined}>{expired
        ? "This sign-in request expired. Start again from the Moyai app."
        : "Continue only if you just chose to sign in from the Moyai app on this device."}</p>
      <div className="slack-confirm-actions">
        <Button variant="ghost" disabled={busy} onClick={() => { clearDesktopRequest(); onDone() }}>{expired ? "Open Moyai here" : "Cancel"}</Button>
        {!expired && <Button disabled={busy} onClick={() => void approve()}>{busy ? "Signing in…" : "Continue"}</Button>}
      </div>
    </section>
  </main>
}
