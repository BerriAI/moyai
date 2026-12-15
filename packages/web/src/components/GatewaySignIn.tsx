import React from "react"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { api } from "../v2-api"

export interface GatewayAccount {
  name: string
  teamId: string | null
  role: "member" | "admin"
  gatewaySignIn?: boolean
}

export function GatewaySignIn({ children }: { children: (account?: GatewayAccount) => React.ReactNode }) {
  const [status, setStatus] = React.useState<"loading" | "ready" | "login" | "error">("loading")
  const [authMode, setAuthMode] = React.useState<"litellm" | "oidc">("litellm")
  const [account, setAccount] = React.useState<GatewayAccount>()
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
      if (mode === "litellm" || mode === "oidc") {
        setAuthMode(mode)
        window.addEventListener("moyai-session-ended", signIn)
        const response = await fetch("/api/me")
        if (response.status === 401) return signIn()
        if (!response.ok) throw new Error()
        setAccount({ ...(await response.json()).user, gatewaySignIn: true })
      } else {
        const response = await fetch("/api/me").catch(() => null)
        if (response?.ok) {
          setAccount({ ...(await response.json()).user, gatewaySignIn: false })
        }
      }
      setStatus("ready")
    }
    void load().catch(() => setStatus("error"))
    return () => window.removeEventListener("moyai-session-ended", signIn)
  }, [])

  async function begin() {
    setBusy(true)
    try {
      const { url } = authMode === "oidc" ? await api.startOidcLogin() : await api.startGatewayLogin()
      location.assign(url)
    } catch {
      setError(authMode === "oidc"
        ? "Could not reach your identity provider. Please try again."
        : "Could not reach LiteLLM Gateway. Please try again.")
      setBusy(false)
    }
  }

  if (status === "ready") return children(account)
  if (status === "loading") return <main className="center" aria-busy="true"><MoyaiBrand /></main>
  const isOidc = authMode === "oidc"
  return (
    <main className="center">
      <div className="login">
        <MoyaiBrand />
        {status === "error" ? <>
          <p role="alert">Could not load your session.</p>
          <Button onClick={() => location.reload()}>Try again</Button>
        </> : <>
          <h1>Sign in to Moyai</h1>
          <p className="muted">
            {isOidc
              ? "Sign in with your organization’s identity provider."
              : "Use your team’s models and tools through LiteLLM Gateway."}
          </p>
          {error && <p role="alert">{error}</p>}
          <Button onClick={begin} disabled={busy}>
            {busy ? "Connecting…" : isOidc ? "Sign in with SSO" : "Sign in with LiteLLM Gateway"}
          </Button>
        </>}
      </div>
    </main>
  )
}
