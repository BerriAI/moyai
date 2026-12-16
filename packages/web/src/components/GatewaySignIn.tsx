import React from "react"
import { ArrowLeft, ArrowRight } from "lucide-react"
import "./sign-in.css"
import type { AuthOptions, UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { buildSessionUrl, consumePendingSessionId, savePendingSessionId } from "../sessionRoute"
import { api } from "../v2-api"
import { ErrorNotice, Field, errorMessage } from "./ManagementUI"

export interface GatewayAccount {
  id: string
  email: string
  name: string
  teamId: string | null
  role: UserRole
  signIn: "password" | "sso" | null
  mode: AuthOptions["mode"]
  subject?: string
  gatewaySignIn?: boolean
  skillsEnabled?: boolean
  skillsHubUrl?: string
  canSignOut?: boolean
}

/** Modes where people sign in elsewhere first, so the first person to arrive claims the admin role. */
function claimsSetup(mode: AuthOptions["mode"]) {
  return mode === "proxy" || mode === "litellm"
}

/**
 * With single sign-on ready, visitors go straight to the identity provider. `?local` keeps the password form
 * reachable for admins, and a sign-in notice (cancelled, failed, signed out) stops a redirect loop.
 */
function straightToSso(options: AuthOptions) {
  const params = new URLSearchParams(location.search)
  return options.mode === "accounts" && options.ssoSignIn && !params.has("local") && !params.has("signin")
}

const SIGNIN_MESSAGES: Record<string, string> = {
  cancelled: "Sign-in cancelled.",
  failed: "Sign-in failed. Please try again.",
  disabled: "Your Moyai account is disabled. Ask an admin to restore access.",
}

export type AccountUpdate = (patch: Partial<GatewayAccount>) => void

// A draft crosses the SSO redirect in this tab only. Never submit it during sign-in.
const signInDraft = "moyai:sign-in-draft"

export function GatewaySignIn({ children }: {
  children: (account: GatewayAccount | undefined, update: AccountUpdate, draft: string) => React.ReactNode
}) {
  const [draft, setDraft] = React.useState(() => {
    try { return sessionStorage.getItem(signInDraft) ?? "" }
    catch { return "" }
  })
  const [emailLogin, setEmailLogin] = React.useState(() => new URLSearchParams(location.search).has("local"))
  React.useEffect(() => {
    try { sessionStorage.removeItem(signInDraft) } catch { /* Storage is optional. */ }
  }, [])
  const [status, setStatus] = React.useState<"loading" | "ready" | "login" | "setup" | "error">("loading")
  const [options, setOptions] = React.useState<AuthOptions>()
  const [account, setAccount] = React.useState<GatewayAccount>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(() => SIGNIN_MESSAGES[new URLSearchParams(location.search).get("signin") ?? ""] ?? "")

  const updateAccount = React.useCallback<AccountUpdate>(patch => setAccount(current => current && { ...current, ...patch }), [])

  const load = React.useCallback(async () => {
    const config = await api.authConfig()
    setOptions(config)
    const signedIn = config.mode === "accounts" || config.mode === "litellm" || config.mode === "proxy"
    const response = await fetch("/api/me").catch(() => null)
    if (signedIn && response?.status === 401) {
      if (config.setupRequired && config.mode === "accounts") return setStatus("setup")
      if (straightToSso(config)) {
        try {
          savePendingSessionId(location.pathname)
          return location.replace((await api.startOidcLogin()).url)
        } catch (err) {
          setError(errorMessage(err))
        }
      }
      return setStatus("login")
    }
    if (signedIn && !response?.ok) throw new Error()
    if (response?.ok) {
      const { user, signIn, skillsEnabled, skillsHubUrl } = await response.json()
      setAccount({ ...user, signIn, skillsEnabled, skillsHubUrl, mode: config.mode, gatewaySignIn: config.mode === "litellm", canSignOut: config.mode === "accounts" || config.mode === "litellm" })
    }
    if (config.setupRequired && claimsSetup(config.mode)) {
      setStatus("setup")
      return
    }
    const pendingSession = consumePendingSessionId(location.pathname)
    if (pendingSession) {
      const nextUrl = buildSessionUrl(location.href, pendingSession)
      if (nextUrl) history.replaceState(history.state, "", nextUrl)
    }
    setStatus("ready")
  }, [])

  React.useEffect(() => {
    void load().catch(() => setStatus("error"))
  }, [load])

  React.useEffect(() => {
    // Login attempts can also return 401. Only an active session can expire.
    if (status !== "ready") return
    const onSessionEnded = () => {
      setAccount(undefined)
      setDraft("")
      setStatus("login")
    }
    window.addEventListener("moyai-session-ended", onSessionEnded)
    return () => window.removeEventListener("moyai-session-ended", onSessionEnded)
  }, [status])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError("")
    try {
      await action()
      history.replaceState({}, "", location.pathname)
      await load()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function startSso() {
    setBusy(true)
    setError("")
    try {
      const { url } = options?.mode === "litellm" ? await api.startGatewayLogin() : await api.startOidcLogin()
      if (draft) {
        try { sessionStorage.setItem(signInDraft, draft) }
        catch { throw new Error("This browser can’t keep your draft through sign-in. Copy it, then clear the field to continue.") }
      }
      const isRetry = new URLSearchParams(location.search).has("signin")
      if (draft) savePendingSessionId("/")
      else if (!isRetry || location.pathname !== "/") savePendingSessionId(location.pathname)
      location.assign(url)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  if (status === "ready") return children(account, updateAccount, draft)
  if (status === "loading") return <main className="center" aria-busy="true"><MoyaiBrand /></main>
  if (status === "error") return <main className="center"><div className="login">
    <MoyaiBrand />
    <p role="alert">Could not load your session.</p>
    <Button onClick={() => location.reload()}>Try again</Button>
  </div></main>

  if (status === "setup") return <main className="center"><div className="login">
    <MoyaiBrand />
    <div className="login-heading">
      <h1>Set up Moyai</h1>
      <p className="muted">{options && claimsSetup(options.mode)
        ? "You’ll be the first workspace admin."
        : "Create the first admin account for this workspace."}</p>
    </div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {options && claimsSetup(options.mode)
      ? <Button className="login-submit" disabled={busy} onClick={() => void run(api.claimAdmin)}>
          {busy ? "Setting up…" : "Become admin"}
        </Button>
      : <form className="login-form" onSubmit={event => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          void run(() => api.setup({ name: String(form.get("name")), email: String(form.get("email")), password: String(form.get("password")) }))
        }}>
          <Field label="Full name"><input className="management-input" name="name" autoComplete="name" required maxLength={160} autoFocus /></Field>
          <Field label="Work email"><input className="management-input" name="email" type="email" autoComplete="email" required maxLength={254} /></Field>
          <Field label="Password" hint="At least 12 characters.">
            <input className="management-input" name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} />
          </Field>
          <Button className="login-submit" type="submit" disabled={busy}>{busy ? "Creating account…" : "Create admin account"}</Button>
        </form>}
  </div></main>

  const sso = options?.ssoSignIn
  const params = new URLSearchParams(location.search)
  const signedOut = params.get("signin") === "signed_out"
  const password = options?.passwordSignIn && (!sso || options.mode !== "accounts" || params.has("local"))
  if (sso && (!emailLogin || !password)) return <main className="sign-in">
    <MoyaiBrand />
    <section className="sign-in-draft">
      <h1>{signedOut ? "You’re signed out." : "What are we building?"}</h1>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="composer">
        <textarea rows={4} value={draft} placeholder="Describe a task or ask a question…"
          aria-label="Optional draft" onChange={event => setDraft(event.target.value)} disabled={busy} />
        <div className="sign-in-actions">
          {password && <Button variant="ghost" onClick={() => { setError(""); setEmailLogin(true) }} disabled={busy}>Sign in with email</Button>}
          <Button size="lg" onClick={() => void startSso()} disabled={busy}>
            {busy ? "Signing in…" : options.mode === "litellm" ? "Continue with LiteLLM" : "Continue with SSO"}
            <ArrowRight aria-hidden />
          </Button>
        </div>
      </div>
    </section>
  </main>
  return <main className="center"><div className="login">
    <MoyaiBrand />
    <h1>{signedOut ? "You’re signed out." : "Sign in to Moyai"}</h1>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {password && <form className="login-form" onSubmit={event => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      void run(() => api.passwordSignIn(String(form.get("email")), String(form.get("password"))))
    }}>
      <Field label="Email"><input className="management-input" name="email" type="email" autoComplete="username" required maxLength={254} autoFocus /></Field>
      <Field label="Password"><input className="management-input" name="password" type="password" autoComplete="current-password" required maxLength={256} /></Field>
      <Button className="login-submit" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
    </form>}
    {sso && <Button variant="ghost" disabled={busy} onClick={() => { setError(""); setEmailLogin(false) }}>
      <ArrowLeft />Back to sign in
    </Button>}
    {!sso && !password && <p className="muted">Sign in through your organization’s access proxy.</p>}
  </div></main>
}
