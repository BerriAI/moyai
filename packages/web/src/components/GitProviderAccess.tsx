import React from "react"
import { ExternalLink, FolderGit2, GitBranch, Gitlab, KeyRound, LockKeyhole, RefreshCw, Webhook, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api, type GitHubRepository, type GitProviderAdminSettings, type GitProviderId, type GitProviderStatus } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import "./github-access.css"

/** What the shared card needs to know about a non-GitHub Git provider. */
export interface GitProviderInfo {
  id: GitProviderId
  label: string
  icon: LucideIcon
  changeNoun: string
  repositoryNoun: string
  defaultUrl: string
  webhookEvents: string[]
}

export const gitProviders: GitProviderInfo[] = [{
  id: "gitlab", label: "GitLab", icon: Gitlab, changeNoun: "merge request", repositoryNoun: "project",
  defaultUrl: "https://gitlab.com",
  webhookEvents: ["Merge request events", "Comments", "Pipeline events", "Job events"],
}]

function canViewProjects(status: GitProviderStatus | null, workspace: boolean) {
  return status?.configured === true && (workspace ? status.bot && !status.connected : status.connected)
}

/** Account linking, repositories, admin configuration and webhook details for a Git provider other than GitHub. */
export function GitProviderAccess({ provider, workspace, result, returnError }: {
  provider: GitProviderInfo; workspace: boolean; result?: string | null; returnError?: string | null
}) {
  const { id: providerId, label, icon: Icon, changeNoun, repositoryNoun, defaultUrl } = provider
  const [status, setStatus] = React.useState<GitProviderStatus | null>(null)
  const [adminSettings, setAdminSettings] = React.useState<GitProviderAdminSettings | null>(null)
  const [repos, setRepos] = React.useState<GitHubRepository[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [actionError, setActionError] = React.useState(returnError ?? "")
  const [notice, setNotice] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const [configuring, setConfiguring] = React.useState(false)
  const [confirmRemove, setConfirmRemove] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const [urlDraft, setUrlDraft] = React.useState(defaultUrl)
  const [clientIdDraft, setClientIdDraft] = React.useState("")
  const [botTokenDraft, setBotTokenDraft] = React.useState("")
  const [clearBotToken, setClearBotToken] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const requestId = React.useRef(0)

  const refresh = React.useCallback(async () => {
    const id = ++requestId.current
    setLoading(true); setError("")
    try {
      const next = await api.gitProviderStatus(providerId)
      if (id !== requestId.current) return
      setStatus(next)
      if (canViewProjects(next, workspace)) {
        const catalog = await api.gitProviderRepositories(providerId)
        if (id === requestId.current) setRepos(catalog.repositories)
      } else setRepos([])
    } catch (e) { if (id === requestId.current) { setError(errorMessage(e)); setRepos([]) } }
    finally { if (id === requestId.current) setLoading(false) }
  }, [providerId, workspace])
  React.useEffect(() => {
    if (!returnError) return
    setActionError(returnError)
  }, [returnError])

  React.useEffect(() => {
    void refresh()
    return () => { requestId.current++ }
  }, [refresh])

  async function openConfigure() {
    if (busy) return
    setBusy(true); setActionError(""); setNotice(""); setClearBotToken(false); setBotTokenDraft("")
    try {
      const current = await api.gitProviderAdminSettings(providerId)
      setAdminSettings(current)
      setUrlDraft(current.url ?? defaultUrl)
      setClientIdDraft(current.clientId ?? "")
      setConfiguring(true)
    } catch (e) {
      setActionError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  function closeConfigure(next: boolean) {
    if (busy) return
    setActionError("")
    setConfiguring(next)
  }

  async function saveSettings(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const url = String(fields.get("url") ?? "").trim()
    const clientId = String(fields.get("clientId") ?? "").trim()
    const clientSecret = String(fields.get("clientSecret") ?? "").trim()
    const botToken = String(fields.get("botToken") ?? "").trim()
    setBusy(true); setActionError(""); setNotice("")
    try {
      const saved = await api.saveGitProviderAdminSettings(providerId, {
        url,
        clientId: clientId || null,
        ...(clientId ? (clientSecret ? { clientSecret } : {}) : { clientSecret: null }),
        ...(sameInstance && clearBotToken ? { botToken: null } : botToken ? { botToken } : {}),
      })
      setAdminSettings(saved)
      setConfiguring(false)
      setNotice(`${label} settings saved.`)
      await refresh()
    } catch (e) {
      setActionError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  async function removeSettings() {
    setBusy(true); setActionError(""); setNotice("")
    try {
      await api.clearGitProviderAdminSettings(providerId)
      setAdminSettings(null)
      setConfirmRemove(false)
      setConfiguring(false)
      setNotice(`${label} configuration removed.`)
      await refresh()
    } catch (e) {
      setActionError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  async function disconnect() {
    setBusy(true); setActionError(""); setNotice("")
    try {
      await api.disconnectGitProvider(providerId)
      setConfirm(false)
      setOpen(false)
      await refresh()
      setNotice(`Your ${label} account was disconnected.`)
    } catch (e) { setActionError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  const configured = status?.configured === true
  const host = configured ? status.host : ""
  const description = loading && !status ? `Checking ${label} access…`
    : !configured ? (workspace
        ? `Configure ${label} to let users link accounts and work with ${repositoryNoun}s.`
        : `Ask an admin to connect ${label}.`)
    : workspace ? `${label} is configured on ${host}. Manage the app credentials on this deployment.`
    : status.connected ? `Linked as @${status.username} on ${host}. Moyai pushes and opens ${changeNoun}s as you.`
    : status.oauth ? `Link your ${host} account so Moyai can clone, push and open ${changeNoun}s as you.`
    : `Moyai uses the deployment's ${label} bot on ${host}. Account linking is not configured.`
  const connectionSummary = configured
    ? [host, status.oauth && "OAuth app", status.bot && "Bot token"].filter(Boolean).join(" · ")
    : ""
  const query = search.trim().toLowerCase()
  const filtered = query ? repos.filter(repo => repo.fullName.toLowerCase().includes(query)) : repos
  const callbackUrl = adminSettings?.oauthCallbackUrl ?? `${window.location.origin}/api/${providerId}/oauth/callback`
  const sameInstance = Boolean(adminSettings?.url)
    && urlDraft.trim().replace(/\/+$/, "").toLowerCase() === adminSettings!.url!.toLowerCase()
  const sameClientId = sameInstance && clientIdDraft.trim() === (adminSettings?.clientId ?? "")
  const instanceSwitching = Boolean(adminSettings?.configured) && !sameInstance

  return <section aria-label={`${label} repository access`}>
    <div className="management-row integration-access">
      <Icon size={21} />
      <div className="management-row-copy"><h2>{label}</h2><p>{description}</p></div>
      <div className="management-actions">
        {error ? <Button variant="outline" disabled={loading} onClick={() => void refresh()}>Retry</Button>
          : canViewProjects(status, workspace) ? <Button variant="outline" onClick={() => { setOpen(true); setSearch("") }}>View {repositoryNoun}s</Button>
          : workspace && status && !configured && <Button variant="outline" disabled={busy} onClick={() => void openConfigure()}>Configure {label}</Button>}
        {!workspace && configured && status.oauth && !status.connected && <Button variant="outline" asChild>
          <a href={`/api/${providerId}/oauth/start`}>Link account</a>
        </Button>}
        {!workspace && configured && status.connected && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
      </div>
    </div>
    {workspace && configured && <div className="management-row integration-access">
      <KeyRound size={21} aria-hidden />
      <div className="management-row-copy"><h2>{label} connection</h2><p>{connectionSummary}</p></div>
      <Button variant="outline" disabled={busy} onClick={() => void openConfigure()}>Update settings</Button>
    </div>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!configuring && !confirm && !confirmRemove && actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    {(notice || (result === "connected" && configured && status.connected)) &&
      <p className="management-status active" role="status">{notice || `${label} account linked.`}</p>}
    {workspace && configured && <GitProviderWebhookSettings key={status.url} provider={provider} />}

    <ManagementDialog open={configuring} onOpenChange={closeConfigure} title={`Configure ${label}`}
      description="Moyai encrypts the credentials you save."
      footer={<>
        {configured && <Button variant="ghost" disabled={busy} onClick={() => { setActionError(""); setConfirmRemove(true) }}>Remove…</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => closeConfigure(false)}>Cancel</Button>
        <Button type="submit" form={`${providerId}-settings-form`} disabled={busy}>{busy ? "Saving…" : "Save settings"}</Button>
      </>}>
      <form className="management-form" id={`${providerId}-settings-form`} key={`${adminSettings?.url ?? ""}:${adminSettings?.clientId ?? ""}:${adminSettings?.hasClientSecret}:${adminSettings?.hasBotToken}`} onSubmit={saveSettings}>
        <p>Create a confidential {label} OAuth application with the <code>api</code> scope, or enter a bot token, or both.</p>
        <CopyValue label="OAuth redirect URI" value={callbackUrl} />
        <Field label="Instance URL" hint={instanceSwitching
          ? "Changing the instance URL clears the saved webhook secret and requires re-entering credentials for the new host."
          : `The https:// root of your ${label} instance.`}>
          <input name="url" type="url" required maxLength={512} value={urlDraft}
            onChange={event => setUrlDraft(event.target.value)}
            placeholder={defaultUrl} autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="OAuth Application ID" hint="Optional when using a bot token only.">
          <input name="clientId" maxLength={256} value={clientIdDraft}
            onChange={event => setClientIdDraft(event.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="OAuth Client Secret" hint="Moyai encrypts the secret and won't display it after saving.">
          <input name="clientSecret" type="password" maxLength={512} autoComplete="new-password"
            placeholder={sameClientId && adminSettings?.hasClientSecret ? "Saved — leave blank to keep" : ""} />
        </Field>
        <Field label="Bot token" hint="Optional group/project access token or service account token with Developer role and api scope.">
          <input name="botToken" type="password" maxLength={512} autoComplete="new-password"
            value={botTokenDraft} onChange={event => setBotTokenDraft(event.target.value)}
            disabled={sameInstance && clearBotToken}
            placeholder={sameInstance && adminSettings?.hasBotToken ? "Saved — leave blank to keep" : ""} />
        </Field>
        {sameInstance && adminSettings?.hasBotToken && <label className="management-check">
          <input type="checkbox" checked={clearBotToken} onChange={event => {
            const checked = event.target.checked
            setClearBotToken(checked)
            if (checked) setBotTokenDraft("")
          }} />
          <span>Remove saved bot token</span>
        </label>}
        {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
      </form>
    </ManagementDialog>

    <ManagementDialog open={confirmRemove} onOpenChange={value => { if (!busy) setConfirmRemove(value) }} title={`Remove ${label} configuration?`}
      description={`Moyai will stop accessing ${host || label} and clear the saved ${label} webhook secret.`}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setConfirmRemove(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void removeSettings()}>{busy ? "Removing…" : "Remove"}</Button>
      </>}>
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    </ManagementDialog>

    <ManagementDialog wide open={open} onOpenChange={setOpen} title={`${label} ${repositoryNoun}s`} description={host || undefined}
      footer={<>
        {!workspace && configured && status.connected && <Button variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>}
        <Button onClick={() => { setOpen(false); void refresh() }}>Done</Button>
      </>}>
      <div className="management-toolbar">
        <SearchField value={search} onChange={setSearch} placeholder={`Search ${repositoryNoun}s`} />
        <Button variant="ghost" size="icon" aria-label={`Refresh ${label} access`} disabled={loading}
          onClick={() => void refresh()}><RefreshCw className={loading ? "spinning" : undefined} /></Button>
      </div>
      <div className="github-repo-list">{filtered.map(repo => <div className="management-row" key={repo.id}>
        <FolderGit2 size={18} />
        <div className="management-row-copy">
          <a href={repo.htmlUrl} target="_blank" rel="noreferrer">{repo.fullName}<ExternalLink size={12} /></a>
          {repo.description && <p>{repo.description}</p>}
          <small><GitBranch size={13} />{repo.defaultBranch}</small>
        </div>
        <span className="management-status">{repo.private && <LockKeyhole size={13} />}{repo.private ? "Private" : "Public"}</span>
      </div>)}</div>
      {!filtered.length && !loading && <EmptyState icon={FolderGit2}
        title={search ? `No matching ${repositoryNoun}s` : `No ${repositoryNoun}s with write access`}
        description={search ? "Try another name." : `Moyai lists ${repositoryNoun}s where you can push branches.`} />}
    </ManagementDialog>

    <ManagementDialog open={confirm} onOpenChange={value => { if (!busy) setConfirm(value) }} title={`Disconnect ${label}?`}
      description={configured && status.username ? `Moyai will lose access through @${status.username}.` : undefined}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void disconnect()}>{busy ? "Disconnecting…" : "Disconnect"}</Button></>}>
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    </ManagementDialog>
  </section>
}

function GitProviderWebhookSettings({ provider }: { provider: GitProviderInfo }) {
  const { id: providerId, label, changeNoun, repositoryNoun, webhookEvents } = provider
  const [settings, setSettings] = React.useState<{ configured: boolean; url: string } | null>(null)
  const [dialog, setDialog] = React.useState<"edit" | "clear" | null>(null)
  const [generatedSecret, setGeneratedSecret] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  const refresh = React.useCallback(async () => {
    setError("")
    try { setSettings(await api.gitProviderWebhookSettings(providerId)) }
    catch (e) { setError(errorMessage(e)) }
  }, [providerId])
  React.useEffect(() => { void refresh() }, [refresh])

  function show(next: typeof dialog) {
    if (busy) return
    setError("")
    setGeneratedSecret(null)
    setDialog(next)
  }

  async function generate() {
    setBusy(true); setError("")
    try {
      const { configured, url, secret } = await api.generateGitProviderWebhookSecret(providerId)
      setSettings({ configured, url })
      setGeneratedSecret(secret)
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  async function save(secret: string | null) {
    setBusy(true); setError("")
    try {
      setSettings(await api.saveGitProviderWebhookSecret(providerId, secret))
      setDialog(null)
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  return <section aria-label={`${label} webhooks`}>
    <div className="management-row integration-access">
      <Webhook size={21} aria-hidden />
      <div className="management-row-copy">
        <h2>{label} webhooks</h2>
        <p>Let {label} send {changeNoun} and CI activity to Moyai.</p>
        <span role="status" className={`management-status${settings?.configured ? " active" : ""}`}>
          {settings ? (settings.configured ? "Signing secret configured" : "Signing secret not configured")
            : error ? "Status unavailable" : "Checking signing secret…"}
        </span>
      </div>
      {settings ? <Button variant="outline" onClick={() => show("edit")}>{settings.configured ? "Manage webhook" : "Set up webhook"}</Button>
        : error && <Button variant="outline" onClick={() => void refresh()}>Retry</Button>}
    </div>
    {!dialog && error && <ErrorNotice>{error}</ErrorNotice>}
    {settings && <ManagementDialog open={dialog === "edit"} onOpenChange={open => { if (!open) show(null) }}
      title={`${label} webhook`} description={`Use the same secret token in Moyai and your ${label} webhook.`}
      footer={generatedSecret ? <Button onClick={() => show(null)}>Done</Button> : <>
        {settings.configured && <Button variant="ghost" disabled={busy} onClick={() => show("clear")}>Clear secret…</Button>}
        <Button variant="outline" disabled={busy} onClick={() => show(null)}>Cancel</Button>
      </>}>
      <div className="management-form">
        <CopyValue label="Webhook URL" value={settings.url} />
        <div className="github-webhook-events">
          <h3>Webhook events</h3>
          <p>Add the URL as a {repositoryNoun} or group webhook and subscribe to these events.</p>
          <ul>{webhookEvents.map(event => <li key={event}>{event}</li>)}</ul>
        </div>
        {generatedSecret ? <div className="github-webhook-signing" role="status">
          <h3>Copy your new secret</h3>
          <p>Paste it into the Secret token field in your {label} webhook settings. You won't be able to see it again after closing this dialog.</p>
          <CopyValue label="Generated signing secret" value={generatedSecret} />
        </div> : <>
          <div className="github-webhook-signing">
            <h3>Signing secret</h3>
            <p>{settings.configured
              ? `Rotating replaces the current secret immediately. Update your ${label} webhook to resume deliveries.`
              : `Generate a secret in Moyai, then copy it into your ${label} webhook.`}</p>
            <Button disabled={busy} onClick={() => void generate()}>{settings.configured ? "Rotate secret" : "Generate secret"}</Button>
          </div>
          <details className="github-webhook-manual">
            <summary>Use an existing secret</summary>
            <form className="management-form" onSubmit={event => {
              event.preventDefault()
              void save(String(new FormData(event.currentTarget).get("secret")))
            }}>
              <Field label="Signing secret" hint="Moyai encrypts the secret and won't display it after saving.">
                <input name="secret" type="password" required maxLength={1024} autoComplete="new-password" />
              </Field>
              <Button type="submit" variant="outline" disabled={busy}>Save secret</Button>
            </form>
          </details>
        </>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </div>
    </ManagementDialog>}
    <ManagementDialog open={dialog === "clear"} onOpenChange={open => { if (!open) show(null) }} title={`Clear ${label} webhook secret?`}
      description={`${label} watches will be unavailable until you save a new secret.`}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={() => show("edit")}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void save(null)}>{busy ? "Clearing…" : "Clear secret"}</Button>
      </>}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>
  </section>
}
