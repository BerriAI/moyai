import React from "react"
import { useLocation, useNavigate } from "react-router"
import { ArrowLeft, ArrowRight } from "lucide-react"
import "./sign-in.css"
import type { AuthOptions, KnowledgeSkips, Permission, SessionPreference, UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import liteLLMBlue from "../assets/litellm-logo-blue.png"
import liteLLMWhite from "../assets/litellm-logo-white.png"
import { consumePendingRoute, savePendingRoute } from "../appRoute"
import { createSessionLoader, createSessionRecovery, shouldRetrySessionLoadOnPageShow, straightToSso } from "../sessionRecovery"
import { api } from "../v2-api"
import { clearDeviceSessions } from "../deviceSessions"
import { dropBootRequests, takeBootRequest } from "../bootRequests"
import { desktop } from "../desktop"
import { keepSame } from "../sameData"
import { ErrorNotice, Field, errorMessage } from "./ManagementUI"

export interface GatewayAccount {
  id: string
  email: string
  name: string
  teamId: string | null
  /** Admin-set display name for the team; show it instead of the raw team id when present. */
  teamAlias?: string | null
  sessionPreference?: SessionPreference | null
  responsePreference?: string | null
  knowledgeSkips?: KnowledgeSkips | null
  role: UserRole
  /** Resolved for the session's role; gates which settings surfaces appear. */
  permissions?: Permission[]
  signIn: "password" | "sso" | null
  mode: AuthOptions["mode"]
  subject?: string
  /** The user-directory row this session belongs to; one password account can also sign in with SSO. */
  directoryId?: string | null
  personalGateway?: boolean
  gatewaySignIn?: boolean
  skillsEnabled?: boolean
  skillsHubUrl?: string
  /** Whether a LiteLLM gateway is connected. Unset where the deployment cannot say. */
  gatewayConnected?: boolean
  /** Gateway usage dashboard pre-filtered to Moyai's request tag. */
  usageUrl?: string
  canSignOut?: boolean
}

/** Modes where people sign in elsewhere first, so the first person to arrive claims the admin role. */
function claimsSetup(mode: AuthOptions["mode"]) {
  return mode === "proxy" || mode === "litellm"
}

const SIGNIN_MESSAGES: Record<string, string> = {
  cancelled: "Sign-in cancelled.",
  failed: "Sign-in failed. Please try again.",
  disabled: "Your Moyai account is disabled. Ask an admin to restore access.",
}

export type AccountUpdate = (patch: Partial<GatewayAccount>) => void

/** The account as the app holds it, from what `/api/me` answered. */
function accountFrom(me: Record<string, unknown> & { user: object }, mode: AuthOptions["mode"]): GatewayAccount {
  const { user, directoryId, teamAlias, sessionPreference, responsePreference, knowledgeSkips, signIn, gatewaySignIn, personalGateway, skillsEnabled, skillsHubUrl, gatewayConnected, usageUrl } = me
  return {
    ...user, directoryId: directoryId ?? null, teamAlias: teamAlias ?? null, sessionPreference, responsePreference, knowledgeSkips, signIn, personalGateway, skillsEnabled, skillsHubUrl, gatewayConnected, usageUrl, mode,
    gatewaySignIn: gatewaySignIn ?? mode === "litellm",
    canSignOut: mode === "accounts" || mode === "litellm",
  } as GatewayAccount
}

function saveCurrentRoute() {
  savePendingRoute(location.pathname + location.search + location.hash)
}

export function GatewaySignIn({ children }: {
  children: (account: GatewayAccount | undefined, update: AccountUpdate) => React.ReactNode
}) {
  const routerLocation = useLocation()
  const routerNavigate = useNavigate()
  const locationRef = React.useRef(routerLocation)
  locationRef.current = routerLocation
  // The router hands out a new navigate function whenever the path changes. Reading it through a ref keeps
  // `load` the same function, so opening a session does not check the sign-in again and redraw the app twice.
  const navigateRef = React.useRef(routerNavigate)
  navigateRef.current = routerNavigate
  const [emailLogin, setEmailLogin] = React.useState(() => new URLSearchParams(routerLocation.search).has("local"))
  const [status, setStatus] = React.useState<"loading" | "ready" | "login" | "setup" | "error">("loading")
  const statusRef = React.useRef(status)
  statusRef.current = status
  const loaderRef = React.useRef<ReturnType<typeof createSessionLoader> | null>(null)
  if (!loaderRef.current) loaderRef.current = createSessionLoader()
  const [options, setOptions] = React.useState<AuthOptions>()
  const [account, setAccount] = React.useState<GatewayAccount>()
  const [busy, setBusy] = React.useState(false)
  const [inBrowser, setInBrowser] = React.useState(false)
  const [error, setError] = React.useState(() => SIGNIN_MESSAGES[new URLSearchParams(routerLocation.search).get("signin") ?? ""] ?? "")

  // The fields the app itself changed while a read of the account was on its way. That read keeps them as they
  // are, since its answer was asked for before the change and would put the old value back.
  const changedMeanwhile = React.useRef<Set<string> | undefined>(undefined)
  const updateAccount = React.useCallback<AccountUpdate>(patch => {
    for (const field of Object.keys(patch)) changedMeanwhile.current?.add(field)
    setAccount(current => current && { ...current, ...patch })
  }, [])

  const load = React.useCallback(async () => {
    await loaderRef.current!.run(async (signal, isCurrent) => {
      const config = await api.authConfig(signal)
      if (!isCurrent()) return
      setOptions(known => keepSame(known, config))
      const signedIn = config.mode === "accounts" || config.mode === "litellm" || config.mode === "proxy"
      const response = (await takeBootRequest("/api/me")) ?? await fetch("/api/me", { cache: "no-store", signal }).catch(() => null)
      if (!isCurrent()) return
      // Nobody is signed in, so whatever the last sign-in stored on this device goes.
      if (response?.status === 401) void clearDeviceSessions()
      if (signedIn && response?.status === 401) {
        if (config.setupRequired && config.mode === "accounts") return setStatus("setup")
        if (straightToSso(config, location.search)) {
          try {
            saveCurrentRoute()
            const { url } = config.mode === "litellm" ? await api.startGatewayLogin(signal) : await api.startOidcLogin(signal)
            if (!isCurrent()) return
            return location.replace(url)
          } catch (err) {
            if (!isCurrent()) return
            setError(errorMessage(err))
          }
        }
        return setStatus("login")
      }
      if (signedIn && !response?.ok) throw new Error()
      if (response?.ok) {
        const account = accountFrom(await response.json(), config.mode)
        if (!isCurrent()) return
        setAccount(known => keepSame(known, account))
      }
      if (config.setupRequired && claimsSetup(config.mode)) {
        setStatus("setup")
        return
      }
      const pendingRoute = consumePendingRoute(locationRef.current.pathname)
      if (pendingRoute) navigateRef.current(pendingRoute, { replace: true })
      setStatus("ready")
    })
  }, [])

  React.useEffect(() => {
    const loader = loaderRef.current!
    const runLoad = () => {
      void load().catch(() => setStatus("error"))
    }
    runLoad()
    const onPageHide = () => {
      loader.abort()
      // A page restored later asks again, as it did before the page fetched anything early.
      dropBootRequests()
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (!shouldRetrySessionLoadOnPageShow(event.persisted, statusRef.current, loader.wasInterrupted())) return
      setStatus("loading")
      runLoad()
    }
    window.addEventListener("pagehide", onPageHide)
    window.addEventListener("pageshow", onPageShow)
    return () => {
      loader.abort()
      window.removeEventListener("pagehide", onPageHide)
      window.removeEventListener("pageshow", onPageShow)
    }
  }, [load])

  React.useEffect(() => {
    if (status !== "loading" && status !== "ready") dropBootRequests()
  }, [status])

  const mode = options?.mode
  const signedIn = Boolean(account)
  React.useEffect(() => {
    // A role, a team or a login can change while the tab is away, so the account is read again on the way back.
    // The same answer changes nothing, a failed read keeps what is shown, and a login that ended goes to sign-in.
    // Without an account there is nothing to read again, and no login that could have ended.
    if (status !== "ready" || !mode || !signedIn) return
    let request: AbortController | undefined
    const refresh = async () => {
      if (document.visibilityState !== "visible") return
      request?.abort()
      const { signal } = request = new AbortController()
      const changed = changedMeanwhile.current = new Set<string>()
      // Asked like any other request, so an ended login is handled in one place and signing out is not mistaken for one.
      const me = await api.me(signal).catch(() => null)
      if (!me || signal.aborted) return
      setAccount(known => {
        if (!known) return known
        const answer = accountFrom(me, mode)
        // Someone else signed in from another tab: nothing the app changed for the last person carries over.
        if (answer.id !== known.id) return answer
        const kept = Object.fromEntries([...changed].map(field => [field, known[field as keyof GatewayAccount]]))
        return keepSame(known, { ...answer, ...kept })
      })
    }
    document.addEventListener("visibilitychange", refresh)
    return () => {
      request?.abort()
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [status, mode, signedIn])

  React.useEffect(() => {
    // Login attempts can also return 401. Only an active session can expire.
    if (status !== "ready") return
    const recovery = createSessionRecovery()
    const onSessionEnded = () => {
      setAccount(undefined)
      void recovery.recover({
        options,
        search: location.search,
        startOidcLogin: api.startOidcLogin,
        startGatewayLogin: api.startGatewayLogin,
        savePendingRoute: saveCurrentRoute,
        replace: url => location.replace(url),
        showLogin: () => setStatus("login"),
      })
    }
    window.addEventListener("moyai-session-ended", onSessionEnded)
    window.addEventListener("pageshow", recovery.reset)
    return () => {
      window.removeEventListener("moyai-session-ended", onSessionEnded)
      window.removeEventListener("pageshow", recovery.reset)
      recovery.dispose()
    }
  }, [status, options])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError("")
    try {
      await action()
      const params = new URLSearchParams(locationRef.current.search)
      params.delete("local")
      params.delete("signin")
      const search = params.toString()
      routerNavigate(
        { pathname: locationRef.current.pathname, search: search ? `?${search}` : "", hash: locationRef.current.hash },
        { replace: true },
      )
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
      if (desktop) {
        await desktop.signIn()
        setInBrowser(true)
        return setBusy(false)
      }
      const { url } = options?.mode === "litellm" ? await api.startGatewayLogin() : await api.startOidcLogin()
      const isRetry = new URLSearchParams(location.search).has("signin")
      if (!isRetry || location.pathname !== "/") saveCurrentRoute()
      location.assign(url)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  if (status === "ready") return children(account, updateAccount)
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
  const showSso = sso && (!emailLogin || !password)
  const showPassword = password && !showSso
  return <main className="sign-in">
    <section className="sign-in-content">
      <header>
        <h1><MoyaiBrand /></h1>
        {signedOut && <p className="muted">You’re signed out.</p>}
        {!sso && !password
          ? <p className="muted">Sign in through your organization’s access proxy.</p>
          : !signedOut && <p className="muted">Sign in to your workspace</p>}
      </header>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {showSso && <div className="sign-in-actions">
        <Button size="lg" onClick={() => void startSso()} disabled={busy}>
          {busy ? "Signing in…" : options.mode === "litellm" && !options.localWorkspace ? "Continue with LiteLLM" : "Continue with SSO"}
          <ArrowRight aria-hidden />
        </Button>
        {inBrowser && <p className="muted" role="status">Finish signing in in your browser. Nothing opened? Try again.</p>}
        {password && <Button variant="outline" onClick={() => { setError(""); setEmailLogin(true) }} disabled={busy}>Sign in with email</Button>}
      </div>}
      {showPassword && <div className="sign-in-actions">
        <form className="login-form" onSubmit={event => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          void run(() => api.passwordSignIn(String(form.get("email")), String(form.get("password"))))
        }}>
          <Field label="Email"><input className="management-input" name="email" type="email" autoComplete="username" required maxLength={254} autoFocus /></Field>
          <Field label="Password"><input className="management-input" name="password" type="password" autoComplete="current-password" required maxLength={256} /></Field>
          <Button size="lg" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
        </form>
        {sso && <Button variant="ghost" disabled={busy} onClick={() => { setError(""); setEmailLogin(false) }}>
          <ArrowLeft aria-hidden />Back to sign in
        </Button>}
      </div>}
    </section>
    <footer>
      Powered by
      <img className="moyai-brand-mark-dark" src={liteLLMWhite} alt="LiteLLM" />
      <img className="moyai-brand-mark-light" src={liteLLMBlue} alt="LiteLLM" />
    </footer>
  </main>
}
