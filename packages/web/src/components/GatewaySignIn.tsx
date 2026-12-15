import React from "react"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { api } from "../v2-api"

export interface GatewayAccount {
  name: string
  teamId: string | null
}

export function GatewaySignIn({ children }: { children: (account: GatewayAccount | undefined, canManageIntegrations: boolean) => React.ReactNode }) {
  const [status, setStatus] = React.useState<"loading" | "ready" | "login" | "error">("loading")
  const [account, setAccount] = React.useState<GatewayAccount>()
  const [canManageIntegrations, setCanManageIntegrations] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(() => {
    const result = new URLSearchParams(location.search).get("signin")
    if (result === "cancelled") return "Sign-in cancelled."
    return result === "failed" ? "Sign-in failed. Please try again." : ""
  })

  React.useEffect(() => {
    const signIn = () => setStatus("login")
    async function load() {
      const { mode } = await api.authConfig()
      if (mode === "litellm" || mode === "proxy") {
        if (mode === "litellm") window.addEventListener("moyai-session-ended", signIn)
        const response = await fetch("/api/me")
        if (response.status === 401 && mode === "litellm") return signIn()
        if (!response.ok) throw new Error()
        const identity = await response.json()
        if (mode === "litellm") setAccount(identity.user)
        setCanManageIntegrations(identity.canManageIntegrations === true)
      }
      setStatus("ready")
    }
    void load().catch(() => setStatus("error"))
    return () => window.removeEventListener("moyai-session-ended", signIn)
  }, [])

  async function begin() {
    setBusy(true)
    try {
      const { url } = await api.startGatewayLogin()
      location.assign(url)
    } catch {
      setError("Could not reach LiteLLM Gateway. Please try again.")
      setBusy(false)
    }
  }

  if (status === "ready") return children(account, canManageIntegrations)
  if (status === "loading") return <main className="center" aria-busy="true"><MoyaiBrand /></main>
  return (
    <main className="center">
      <div className="login">
        <MoyaiBrand />
        {status === "error" ? <>
          <p role="alert">Could not load your session.</p>
          <Button onClick={() => location.reload()}>Try again</Button>
        </> : <>
          <h1>Sign in to Moyai</h1>
          <p className="muted">Use your team’s models and tools through LiteLLM Gateway.</p>
          {error && <p role="alert">{error}</p>}
          <Button onClick={begin} disabled={busy}>{busy ? "Connecting…" : "Sign in with LiteLLM Gateway"}</Button>
        </>}
      </div>
    </main>
  )
}
