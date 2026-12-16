import React from "react"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { api } from "../v2-api"

export interface GatewayAccount {
  name: string
  teamId: string | null
  role: "member" | "admin"
  gatewaySignIn?: boolean
  skillsEnabled?: boolean
  skillsHubUrl?: string
  canSignOut?: boolean
}

export function GatewaySignIn({ children }: { children: (account?: GatewayAccount) => React.ReactNode }) {
  const [status, setStatus] = React.useState<"loading" | "ready" | "login" | "error">("loading")
  const [authMode, setAuthMode] = React.useState<"litellm" | "oidc">("litellm")
  const [account, setAccount] = React.useState<GatewayAccount>()
  const [busy, setBusy] = React.useState(false)
  const signinParam = React.useMemo(() => new URLSearchParams(location.search).get("signin"), [])
  const [error, setError] = React.useState(() => {
    if (signinParam === "cancelled") return "Sign-in cancelled."
    return signinParam === "failed" ? "Sign-in failed. Please try again." : ""
  })

  React.useEffect(() => {
    let cancelled = false
    let activeMode: "litellm" | "oidc" | undefined
    let redirecting = false
    const skipAutoOidc = signinParam === "cancelled" || signinParam === "failed" || signinParam === "signed_out"
    const signIn = () => { if (!cancelled) setStatus("login") }
    const startOidc = async () => {
      if (cancelled || redirecting) return
      redirecting = true
      setBusy(true)
      try {
        const { url } = await api.startOidcLogin()
        if (!cancelled) location.assign(url)
      } catch {
        redirecting = false
        if (cancelled) return
        setError("Could not reach your identity provider. Please try again.")
        setBusy(false)
        setStatus("login")
      }
    }
    const onSessionEnded = () => {
      if (activeMode === "oidc") return void startOidc()
      signIn()
    }
    async function load() {
      const { mode } = await api.authConfig()
      if (cancelled) return
      if (mode === "litellm" || mode === "oidc") {
        activeMode = mode
        setAuthMode(mode)
        window.addEventListener("moyai-session-ended", onSessionEnded)
        const response = await fetch("/api/me")
        if (cancelled) return
        if (response.status === 401) {
          if (mode === "oidc" && !skipAutoOidc) return startOidc()
          return signIn()
        }
        if (!response.ok) throw new Error()
        const { user, skillsEnabled, skillsHubUrl } = await response.json()
        if (cancelled) return
        setAccount({ ...user, skillsEnabled, skillsHubUrl, gatewaySignIn: mode === "litellm", canSignOut: true })
      } else {
        const response = await fetch("/api/me").catch(() => null)
        if (cancelled) return
        if (response?.ok) {
          setAccount({ ...(await response.json()).user, gatewaySignIn: false, canSignOut: false })
        }
      }
      setStatus("ready")
    }
    void load().catch(() => { if (!cancelled) setStatus("error") })
    return () => {
      cancelled = true
      window.removeEventListener("moyai-session-ended", onSessionEnded)
    }
  }, [signinParam])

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
