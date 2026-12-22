import React from "react"
import { DropdownMenu } from "radix-ui"
import { Activity, BarChart3, Blocks, BookOpenText, Box, Brain, Check, Cloud, Cpu, Download, Github, Slack, KeyRound, MessageSquareWarning, Minus, MoreHorizontal, Plus, Server, ShieldCheck, SlidersHorizontal, Tag, UserRound, Users, UsersRound, type LucideIcon } from "lucide-react"
import type { FeedbackStatus, GatewayAuthMethod, GatewaySettingsInput, GatewaySettingsView, HarnessEntry, MoyaiUser, SessionProfiles, SsoSettingsView, TeamSummary, TeamView, UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type HarnessRoleScope, type ModelItem, type SessionDefaultsView } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage, useLoad } from "./ManagementUI"
import { Initials } from "../brand"
import { SidebarPane } from "./Sidebar"
import { HarnessLogo } from "./HarnessLogo"
import { KnowledgeSettings } from "./KnowledgeSettings"
import { ProfilesSettings } from "./ProfilesSettings"
import { PersonalSessionDefaults } from "./PersonalSessionDefaults"
import { SearchSelect } from "./SearchSelect"
import { GitHubAccess } from "./GitHubAccess"
import { WorkloadIdentitySettings } from "./WorkloadIdentitySettings"
import { RuntimeSettings } from "./RuntimeSettings"
import { GatewayOptionsCard } from "./GatewayOptionsCard"
import { HindsightSettings } from "./HindsightSettings"
import { SlackAccess } from "./SlackAccount"
import { SandboxesSettings } from "./SandboxesSettings"
import { teamAliasFor, teamLabel, userSearchText } from "../teamDisplay"
import { saveAndRefreshCatalog } from "../catalogRefresh"
import { personalSecretNamesLoader, savePersonalSecret } from "../personalSecrets"
import { resolveSettingsSection, type SettingsSection } from "../appRoute"
import "./settings.css"

const WorkspaceIntegrations = React.lazy(() => import("./WorkspaceIntegrations"))
const UsageAnalyticsPanel = React.lazy(() => import("./UsageAnalyticsPanel"))

const ROLE_LABEL: Record<UserRole, string> = { admin: "Admin", member: "Member" }
const roles = (["member", "admin"] as const).map(value => ({ value, label: ROLE_LABEL[value] }))

export default function Settings({ account, onAccountChange, section, onSelectSection, onReplaceSection, collapsed, onCollapse, githubReturn, onGitHubReturnHandled, slackError, onSlackReturnHandled, onGatewayChange, harnesses, models, modelsError, profiles, profileError, onProfilesChange, onRetryProfiles, onCatalogChange, onOpenSession }: {
  account?: GatewayAccount
  onAccountChange: AccountUpdate
  onGatewayChange: (settings: GatewaySettingsView) => void
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsError: string
  profiles?: SessionProfiles
  profileError: string
  onProfilesChange: (profiles: SessionProfiles) => void
  onRetryProfiles: () => void
  onCatalogChange: () => Promise<void>
  onOpenSession: (sessionId: string) => void
  collapsed: boolean
  onCollapse: () => void
  section: SettingsSection
  onSelectSection: (section: SettingsSection) => void
  onReplaceSection: (section: SettingsSection) => void
  githubReturn: { result: string | null; error: string | null }
  onGitHubReturnHandled: () => void
  slackError: string | null
  onSlackReturnHandled: () => void
}) {
  const admin = account?.role === "admin"
  const directory = account?.mode !== "dev"
  const passwordAccounts = account?.mode === "accounts" || account?.mode === "litellm"
  const organization: Array<[SettingsSection, string, LucideIcon]> = [
    ...(directory ? [["members", "Users", UsersRound] as [SettingsSection, string, LucideIcon]] : []),
    ...(directory ? [["teams", "Teams", Tag] as [SettingsSection, string, LucideIcon]] : []),
    ["usage", "Usage", BarChart3],
    ...(directory ? [["telemetry", "Telemetry", Activity] as [SettingsSection, string, LucideIcon]] : []),
    ...(account?.mode === "accounts" ? [["sso", "Single sign-on", KeyRound] as [SettingsSection, string, LucideIcon]] : []),
    ["gateway", "AI Gateway", Server],
    ["harnesses", "Harnesses", Blocks],
    ["sandboxes", "Sandboxes", Box],
    ["runtime", "Runtime", Cpu],
    ["memory", "Memory", Brain],
    ["feedback", "Feedback", MessageSquareWarning],
    ["slack", "Slack", Slack],
    ["github", "GitHub", Github],
    ["cloud-access", "Cloud access", Cloud],
  ]
  const groups: Array<{ label: string; items: Array<[SettingsSection, string, LucideIcon]> }> = [
    { label: "Account", items: [
      ["profile", "Profile", UserRound], ["profiles", "Profiles", SlidersHorizontal], ["secrets", "Secrets", KeyRound],
      ["knowledge", "Knowledge", BookOpenText],
      ...(!admin ? [["usage", "Usage", BarChart3], ["slack", "Slack", Slack], ["github", "GitHub", Github]] as Array<[SettingsSection, string, LucideIcon]> : []),
    ] },
    ...(directory ? [{ label: "Team", items: [["team", "Team members", Users], ["roles", "Roles & permissions", ShieldCheck]] as Array<[SettingsSection, string, LucideIcon]> }] : []),
    ...(admin ? [{ label: "Organization", items: organization }] : []),
  ]
  const visible = groups.flatMap(group => group.items.map(([id]) => id))
  const active = resolveSettingsSection(section, visible)
  React.useLayoutEffect(() => {
    if (active !== section) onReplaceSection(active)
  }, [active, onReplaceSection, section])
  return <div className="settings-layout">
    <SidebarPane title="Settings" className={collapsed ? "settings-nav collapsed" : "settings-nav"} onCollapse={onCollapse}>
      {groups.map(group => <div key={group.label} className="settings-nav-group" role="group" aria-label={group.label}>
        {groups.length > 1 && <h3>{group.label}</h3>}
        {group.items.map(([id, label, Icon]) => <button key={id} className="sidebar-link" type="button" aria-current={active === id ? "page" : undefined} onClick={() => onSelectSection(id)}>
          <Icon size={16} />{label}
        </button>)}
      </div>)}
    </SidebarPane>
    <div className="management-panel" key={active}>
      <div className={active === "usage" ? "panel-content settings-content settings-content-wide" : "panel-content settings-content"}>
        {active === "profile" && account?.personalGateway && <PersonalGateway accountId={account.id} />}
        {active === "profile" && <ProfileSettings account={account} onAccountChange={onAccountChange} />}
        {active === "profile" && account && <PersonalSessionDefaults key={account.id} account={account} onAccountChange={onAccountChange}
          harnesses={harnesses} models={models} profiles={profiles} />}
        {active === "knowledge" && <KnowledgeSettings key={account?.id} />}
        {active === "secrets" && <>
          <PersonalSecrets />
          {admin && (passwordAccounts || account?.mode === "proxy") && <OnePasswordSettings />}
        </>}
        {active === "profiles" && <ProfilesSettings profiles={profiles} loadError={profileError} onChanged={onProfilesChange}
          onRetry={onRetryProfiles} harnesses={harnesses} models={models} modelsError={modelsError} />}
        {active === "usage" && (
          <React.Suspense fallback={<p role="status">Loading usage analytics…</p>}>
            <UsageAnalyticsPanel onOpenSession={onOpenSession} />
          </React.Suspense>
        )}
        {active === "team" && <TeamSettings />}
        {active === "roles" && <RolesSettings />}
        {active === "members" && admin && <UsersSettings currentUserId={account?.directoryId ?? account?.subject ?? account?.id} passwordAccounts={passwordAccounts} />}
        {active === "teams" && admin && <TeamsSettings onAliasSaved={({ id, alias }) => {
          if (id === account?.teamId) onAccountChange({ teamAlias: alias })
        }} />}
        {active === "sso" && admin && <SsoSettings />}
        {active === "gateway" && admin && (
          account?.mode === "accounts"
            ? <GatewaySettings accountId={account.id} onSave={onGatewayChange} signedInWithSso={account.signIn === "sso"} />
            : <section className="settings-section">
                <PanelHeader title="AI Gateway"
                  description={account?.mode === "litellm"
                    ? "Configure LiteLLM request tags and static OAuth login registration for this deployment."
                    : "Configure LiteLLM request tags for this deployment."} />
                <GatewayOptionsCard showLoginRegistration={account?.mode === "litellm"} />
              </section>
        )}
        {active === "harnesses" && admin && <HarnessSettings directory={directory} onChanged={onCatalogChange}
          defaults={<SessionDefaultsSettings harnesses={harnesses} models={models} modelsError={modelsError} onSave={onCatalogChange} />} />}
        {active === "sandboxes" && admin && <SandboxesSettings />}
        {active === "telemetry" && admin && <TelemetrySettings />}
        {active === "runtime" && admin && <RuntimeSettings />}
        {active === "memory" && admin && <HindsightSettings />}
        {active === "feedback" && admin && <FeedbackSettings />}
        {active === "slack" && (admin
          ? <React.Suspense fallback={<p role="status">Loading Slack settings…</p>}>
              <WorkspaceIntegrations allowToolChoice={account?.gatewaySignIn} returnError={slackError} onReturnHandled={onSlackReturnHandled} />
            </React.Suspense>
          : <section className="settings-section">
              <PanelHeader title="Slack" />
              <SlackAccess allowToolChoice={account?.gatewaySignIn} />
            </section>)}
        {active === "cloud-access" && admin && <WorkloadIdentitySettings />}
        {active === "github" && <section className="settings-section">
          <PanelHeader title="GitHub" />
          <GitHubAccess admin={admin} result={githubReturn.result} returnError={githubReturn.error} onReturnHandled={onGitHubReturnHandled} />
        </section>}
      </div>
    </div>
  </div>
}

function OnePasswordSettings() {
  const { data, setData, error, refresh } = useLoad(api.onePassword)
  const [dialog, setDialog] = React.useState<"token" | "disconnect" | null>(null)
  const [failure, setFailure] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const connected = Boolean(data?.vaults.length)
  const disconnecting = dialog === "disconnect"
  const action = connected ? "Replace token" : "Connect 1Password"
  const submitLabel = disconnecting ? "Disconnect" : connected ? "Replace token" : "Connect"
  const pendingLabel = disconnecting ? "Disconnecting…" : "Verifying…"

  function close() {
    setFailure("")
    setDialog(null)
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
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

  return <section className="settings-section">
    <PanelHeader title="1Password" description="Everyone in your organization can use all items in the connected vaults in chat.">
      {connected && <Button variant="outline" onClick={() => setDialog("disconnect")}>Disconnect</Button>}
      {data && <Button onClick={() => setDialog("token")}>{action}</Button>}
    </PanelHeader>
    {error && <ErrorNotice>{error} <Button variant="outline" onClick={refresh}>Retry</Button></ErrorNotice>}
    {connected && <div role="status">
      <strong>Connected vaults</strong>
      <p>{data?.vaults.join(", ")}</p>
    </div>}
    {dialog && <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }}
      title={disconnecting ? "Disconnect 1Password?" : action}
      description={disconnecting
        ? "This stops new requests to 1Password for everyone in your organization."
        : "Give a 1Password service account read-only access to the vaults you want to share. Everyone in your organization can use all items in those vaults."}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={close}>Cancel</Button>
        <Button type="submit" form="onepassword-connection" disabled={busy}>{busy ? pendingLabel : submitLabel}</Button>
      </>}>
      <form id="onepassword-connection" className="management-form" onSubmit={submit}>
        {!disconnecting && <>
          <Field label="Service account token" hint="The server verifies and encrypts the token before saving it.">
            <input name="token" type="password" required maxLength={12000} autoComplete="new-password" autoFocus disabled={busy} />
          </Field>
          <a className="underline" href="https://developer.1password.com/docs/service-accounts/get-started/" target="_blank" rel="noreferrer">
            How to create a 1Password service account
          </a>
        </>}
        {failure && <ErrorNotice>{failure}</ErrorNotice>}
      </form>
    </ManagementDialog>}
  </section>
}

function PersonalSecrets() {
  const [names, setNames] = React.useState<string[]>([])
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [loader] = React.useState(() => personalSecretNamesLoader(api.secretNames, setNames, () => {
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
      await savePersonalSecret(api.changeSecret, name, value, reset, loader.reload)
    } catch {
      setError("Could not update the secret.")
    } finally {
      setBusy(false)
    }
  }
  return <section className="settings-section">
    <PanelHeader title="Secrets" description="Your secrets are available only in turns you start, as MOYAI_SECRET_<NAME>. Saved values cannot be viewed." />
    {error && <p role="alert">{error}</p>}
    {names.length > 0 && <div className="settings-card"><table className="settings-table">
      <thead><tr><th>Name</th><th>Action</th></tr></thead>
      <tbody>{names.map(name => <tr key={name}><td><code>{name}</code></td><td>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void save(name, null)}>Remove</Button>
      </td></tr>)}</tbody>
    </table></div>}
    <form className="settings-card" onSubmit={event => {
      event.preventDefault()
      const form = event.currentTarget
      const data = new FormData(form)
      void save(String(data.get("name")), String(data.get("value")), () => form.reset())
    }}>
      <Field label="Name"><input name="name" required pattern="[A-Z][A-Z0-9_]{0,63}" maxLength={64} autoComplete="off" disabled={busy} /></Field>
      <Field label="Value"><input name="value" required type="password" maxLength={8192} autoComplete="new-password" disabled={busy} /></Field>
      <footer className="settings-card-footer"><Button type="submit" disabled={busy}>Save secret</Button></footer>
    </form>
  </section>
}

function Person({ user, you }: { user: Pick<MoyaiUser, "name" | "email">; you?: boolean }) {
  return <div className="settings-person">
    <Initials name={user.name} />
    <span><strong>{user.name}{you && <em> You</em>}</strong><small>{user.email}</small></span>
  </div>
}

function SignInLabel({ user }: { user: MoyaiUser }) {
  return <span className="settings-tag">{user.signIn === "sso" ? "SSO" : "Password"}</span>
}

function lastActive(user: MoyaiUser) {
  if (!user.lastSignInAt) return "Never"
  return new Date(user.lastSignInAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

function ProfileSettings({ account, onAccountChange }: { account?: GatewayAccount; onAccountChange: AccountUpdate }) {
  const password = account?.signIn === "password"
  const [name, setName] = React.useState(account?.name ?? "")
  const [saved, setSaved] = React.useState("")
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [passwordOpen, setPasswordOpen] = React.useState(false)
  async function save(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true); setError(""); setSaved("")
    try {
      const { user } = await api.updateProfile(name)
      onAccountChange({ name: user.name })
      setSaved("Profile saved.")
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <section className="settings-section">
    <PanelHeader title="Profile" />
    <form className="profile-form" onSubmit={save}>
      <div className="profile-summary">
        <Initials name={account?.name || ""} />
        <div><h2>{account?.name}</h2><p className="management-muted">{account?.email}</p></div>
      </div>
      {password && <Field label="Full name"><input value={name} onChange={event => setName(event.target.value)}
        required maxLength={160} /></Field>}
      <dl className="profile-details">
        <div><dt>Team</dt><dd>{account?.teamId
          ? <>{account.teamAlias ?? account.teamId}{account.teamAlias && <small className="settings-team-id">{account.teamId}</small>}</>
          : "No team"}</dd></div>
        <div><dt>Role</dt><dd>{account && ROLE_LABEL[account.role]}</dd></div>
        <div><dt>Sign-in</dt><dd>{password ? "Password" : "Single sign-on"}</dd></div>
      </dl>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {password && <footer className="settings-card-footer">
        <Button type="button" variant="outline" onClick={() => setPasswordOpen(true)}>Change password</Button>
        <span role="status" className="management-muted">{saved}</span>
        <Button type="submit" disabled={busy || !name.trim() || name === account?.name}>{busy ? "Saving…" : "Save"}</Button>
      </footer>}
    </form>
    {passwordOpen && <PasswordDialog onClose={() => setPasswordOpen(false)} />}
  </section>
}

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    if (form.get("password") !== form.get("confirm")) return setError("The new passwords do not match.")
    setBusy(true); setError("")
    try { await api.changePassword(String(form.get("current")), String(form.get("password"))); onClose() }
    catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }} title="Change password"
    description="You stay signed in here. Other browsers are signed out."
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" form="change-password" disabled={busy}>{busy ? "Saving…" : "Change password"}</Button></>}>
    <form id="change-password" className="management-form" onSubmit={submit}>
      <Field label="Current password"><input name="current" type="password" autoComplete="current-password" required maxLength={256} autoFocus /></Field>
      <Field label="New password" hint="At least 12 characters."><input name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} /></Field>
      <Field label="Confirm new password"><input name="confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={256} /></Field>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

function TeamSettings() {
  const { data: team, error, refresh } = useLoad<TeamView>(api.team)
  const [search, setSearch] = React.useState("")
  const shown = team?.members.filter(member =>
    `${member.name} ${member.email} ${member.role}`.toLowerCase().includes(search.trim().toLowerCase())) ?? []
  return <section className="settings-section">
    <PanelHeader title="Team members">{team?.id && <span className="management-muted">
      {team.alias ?? team.id}{team.alias && <> · {team.id}</>}
    </span>}</PanelHeader>
    {error && <ErrorNotice>{error}<Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>}
    {!team && !error && <p role="status">Loading team…</p>}
    {team && !team.id && <EmptyState icon={Users} title="No team assigned"
      description="Ask an admin to check your team or SSO group." />}
    {team?.id && <div className="management-toolbar">
      <SearchField value={search} onChange={setSearch} placeholder="Search team members" />
      <span className="management-count">{shown.length} {shown.length === 1 ? "member" : "members"}</span>
    </div>}
    {team?.id && !shown.length && <p className="management-muted">No matching team members.</p>}
    {team?.id && shown.length > 0 && <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Name</th><th>Role</th><th>Sign-in</th><th>Last active</th></tr></thead>
        <tbody>{shown.map(member => <tr key={member.id}>
          <td><Person user={member} /></td>
          <td><span className={`settings-role settings-role-${member.role}`}>{ROLE_LABEL[member.role]}</span></td>
          <td><SignInLabel user={member} /></td>
          <td className="settings-muted-cell">{member.disabled ? "Disabled" : lastActive(member)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>
}

const PERMISSIONS: Array<[string, boolean]> = [
  ["Start sessions and chat with bots", true],
  ["Use the team’s LiteLLM models and MCP tools", true],
  ["Create bots and automations", true],
  ["See their team and its members", true],
  ["Add, edit, disable, and remove users", false],
  ["Change anyone’s role", false],
  ["Configure single sign-on", false],
  ["Connect the Slack workspace", false],
]

function RolesSettings() {
  return <section className="settings-section">
    <PanelHeader title="Roles & permissions" description="New SSO users join as members. If there’s no admin, the first user becomes one." />
    <div className="settings-card">
      <table className="settings-table settings-permissions">
        <thead><tr><th>Permission</th><th>Admin</th><th>Member</th></tr></thead>
        <tbody>{PERMISSIONS.map(([permission, member]) => <tr key={permission}>
          <td>{permission}</td>
          <td><Check size={15} aria-label="Allowed" className="settings-allowed" /></td>
          <td>{member ? <Check size={15} aria-label="Allowed" className="settings-allowed" /> : <Minus size={15} aria-label="Not allowed" className="settings-denied" />}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </section>
}

type UserDialog = { kind: "add" } | { kind: "edit"; user: MoyaiUser } | { kind: "remove"; user: MoyaiUser }

function UsersSettings({ currentUserId, passwordAccounts }: { currentUserId?: string; passwordAccounts: boolean }) {
  const { data, setData, error, refresh } = useLoad(api.listUsers)
  const [search, setSearch] = React.useState("")
  const [dialog, setDialog] = React.useState<UserDialog | null>(null)
  const [actionError, setActionError] = React.useState("")
  const users = data?.users ?? []
  const teamAliases = data?.teamAliases ?? {}
  const query = search.trim().toLowerCase()
  const shown = users.filter(user => userSearchText(user, teamAliases).includes(query))
  const teams = [...new Set(users.map(user => user.teamId).filter((team): team is string => Boolean(team)))].sort()

  async function change(user: MoyaiUser, update: Parameters<typeof api.updateUser>[1]) {
    setActionError("")
    try {
      const { user: next } = await api.updateUser(user.id, update)
      setData(current => current && { ...current, users: current.users.map(row => row.id === next.id ? next : row) })
    } catch (err) { setActionError(errorMessage(err)) }
  }

  return <section className="settings-section">
    <PanelHeader title="Users" description="SSO adds people to their LiteLLM team automatically.">
      {passwordAccounts && <Button onClick={() => setDialog({ kind: "add" })}><Plus size={14} /> Add user</Button>}
    </PanelHeader>
    {(error || actionError) && <ErrorNotice>{error || actionError}</ErrorNotice>}
    <div className="management-toolbar">
      <SearchField value={search} onChange={setSearch} placeholder="Search by name, email, or team" />
      <span className="management-count">{shown.length} {shown.length === 1 ? "user" : "users"}</span>
    </div>
    {data && (shown.length ? <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Name</th><th>Team</th><th>Role</th><th>Sign-in</th><th>Last active</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{shown.map(user => <tr key={user.id} className={user.disabled ? "settings-disabled" : undefined}>
          <td><Person user={user} you={user.id === currentUserId} /></td>
          <td>{user.teamId
            ? <span className="settings-team">{teamLabel(user.teamId, teamAliases)}
                {teamAliasFor(user.teamId, teamAliases) && <small className="settings-team-id">{user.teamId}</small>}</span>
            : <span className="settings-muted-cell">None</span>}</td>
          <td>
            <SearchSelect<UserRole> compact label={`Role for ${user.name}`} value={user.role}
              options={roles} onChange={role => void change(user, { role })} />
          </td>
          <td><SignInLabel user={user} /></td>
          <td className="settings-muted-cell">{user.disabled ? <span className="settings-tag settings-tag-danger">Disabled</span> : lastActive(user)}</td>
          <td className="settings-actions-cell">
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild><Button variant="ghost" size="icon" aria-label={`Actions for ${user.name}`}><MoreHorizontal size={16} /></Button></DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="menu settings-menu" align="end" sideOffset={4}>
                  <DropdownMenu.Item className="settings-menu-item" onSelect={() => setDialog({ kind: "edit", user })}>Edit details</DropdownMenu.Item>
                  <DropdownMenu.Item className="settings-menu-item" onSelect={() => void change(user, { disabled: !user.disabled })}>
                    {user.disabled ? "Restore access" : "Disable access"}
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="settings-menu-separator" />
                  <DropdownMenu.Item className="settings-menu-item settings-menu-danger" onSelect={() => setDialog({ kind: "remove", user })}>Remove user</DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </td>
        </tr>)}</tbody>
      </table>
    </div> : <EmptyState icon={UsersRound} title="No matching users" description="Try another name, email, or team." />)}
    <datalist id="settings-teams">{teams.map(team => <option key={team} value={team} label={teamAliasFor(team, teamAliases)} />)}</datalist>
    {dialog?.kind === "add" && <UserEditor passwordAccounts={passwordAccounts} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void refresh() }} />}
    {dialog?.kind === "edit" && <UserEditor user={dialog.user} teamAlias={teamAliasFor(dialog.user.teamId, teamAliases)} passwordAccounts={passwordAccounts} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void refresh() }} />}
    {dialog?.kind === "remove" && <RemoveUser user={dialog.user} onClose={() => setDialog(null)} onRemoved={() => { setDialog(null); void refresh() }} />}
  </section>
}

function UserEditor({ user, teamAlias, passwordAccounts, onClose, onSaved }: { user?: MoyaiUser; teamAlias?: string; passwordAccounts: boolean; onClose: () => void; onSaved: () => void }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const sso = user?.signIn === "sso"
  const [role, setRole] = React.useState<UserRole>(user?.role ?? "member")
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const text = (key: string) => String(form.get(key) ?? "").trim()
    setBusy(true); setError("")
    try {
      if (user) {
        await api.updateUser(user.id, {
          name: text("name"),
          role,
          ...(sso ? {} : { teamId: text("teamId") || null }),
          ...(text("password") ? { password: String(form.get("password")) } : {}),
        })
      } else {
        await api.createUser({ name: text("name"), email: text("email"), role, teamId: text("teamId") || null, password: String(form.get("password")) })
      }
      onSaved()
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }}
    title={user ? `Edit ${user.name}` : "Add user"}
    description={sso ? "SSO manages email and team." : undefined}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" form="user-editor" disabled={busy}>{busy ? "Saving…" : user ? "Save changes" : "Add user"}</Button></>}>
    <form id="user-editor" className="management-form" onSubmit={submit}>
      <Field label="Full name"><input name="name" defaultValue={user?.name} required maxLength={160} autoFocus /></Field>
      <Field label="Email"><input name="email" type="email" defaultValue={user?.email} required={!user} disabled={Boolean(user)} maxLength={254} /></Field>
      <Field label="Team" hint={sso ? "Comes from the identity provider’s group claim." : "The LiteLLM team ID this person uses."}>
        <input name="teamId" list={sso ? undefined : "settings-teams"} defaultValue={(sso ? teamAlias : undefined) ?? user?.teamId ?? ""} disabled={sso} maxLength={255} placeholder="e.g. team-platform" />
        {sso && teamAlias && <small className="settings-team-id">{user?.teamId}</small>}
      </Field>
      <Field label="Role">
        <SearchSelect<UserRole> label="Role" options={roles} value={role} onChange={setRole} />
      </Field>
      {!sso && passwordAccounts && <Field label={user ? "New password" : "Password"} hint={user ? "Leave blank to keep the current password. Setting one signs them out everywhere." : "At least 12 characters. Share it with them securely."}>
        <input name="password" type="password" autoComplete="new-password" required={!user} minLength={12} maxLength={256} />
      </Field>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

function RemoveUser({ user, onClose, onRemoved }: { user: MoyaiUser; onClose: () => void; onRemoved: () => void }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  async function remove() {
    setBusy(true); setError("")
    try { await api.deleteUser(user.id); onRemoved() } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }} title={`Remove ${user.name}?`}
    description={user.signIn === "sso"
      ? "They are signed out now. If they can still sign in with SSO they will join again as a member, so disable access to keep them out."
      : "They are signed out and can no longer sign in with this password account."}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={() => void remove()}>{busy ? "Removing…" : "Remove user"}</Button></>}>
    {error ? <ErrorNotice>{error}</ErrorNotice> : <Person user={user} />}
  </ManagementDialog>
}

function HarnessSettings({ directory, defaults, onChanged }: { directory: boolean; defaults: React.ReactNode; onChanged: () => Promise<void> }) {
  return <section className="settings-section">
    <PanelHeader title="Coding harnesses"
      description="Choose what new sessions start with, which harnesses people can use, and how each one is configured." />
    {defaults}
    {directory && <HarnessAvailability onChanged={onChanged} />}
  </section>
}

function HarnessAvailability({ onChanged }: { onChanged: () => Promise<void> }) {
  const { data, error } = useLoad(api.listTeams)
  const [teamId, setTeamId] = React.useState("")
  const [role, setRole] = React.useState<UserRole>("member")
  const scope = React.useMemo(() => teamId ? { teamId, role } : undefined, [teamId, role])

  return <div className="settings-section-group">
    <h3 className="settings-subheading">Harness configuration</h3>
    <p className="management-muted">Enable harnesses globally or restrict them for a role on a team. Settings merge into the harness's own config in every sandbox before it starts — for Claude Code, the workspace .claude/settings.json (for example extraKnownMarketplaces). At least one harness stays enabled.</p>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!!data?.teams.length && <div className="settings-person">
      <Field label="Team">
        <select className="management-input" value={teamId} onChange={event => setTeamId(event.target.value)}>
          <option value="">All teams (global)</option>
          {data.teams.map(team => <option key={team.id} value={team.id}>{team.alias ?? team.id}</option>)}
        </select>
      </Field>
      {scope && <Field label="Role">
        <select className="management-input" value={role} onChange={event => setRole(event.target.value as UserRole)}>
          {roles.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </Field>}
    </div>}
    <HarnessToggles key={JSON.stringify(scope)} scope={scope} onChanged={onChanged} />
    <HarnessPermissions onChanged={onChanged} />
  </div>
}

function HarnessPermissions({ onChanged }: { onChanged: () => Promise<void> }) {
  const { data, setData, error } = useLoad(api.harnessPermissions)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")

  async function toggle(allowYolo: boolean) {
    setBusy(true); setSaveError("")
    try {
      setData(await api.saveHarnessPermissions(allowYolo))
      await onChanged()
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <>
    <PanelHeader title="Governance"
      description="YOLO mode auto-approves every harness's tool and command requests. Turn it off to make every session ask before tools run, and to hide Always allow." />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {data && <div className="settings-card">
      <label className="management-check">
        <input type="checkbox" checked={data.allowYolo} disabled={busy}
          aria-label="Allow YOLO mode" onChange={event => void toggle(event.target.checked)} />
        {data.allowYolo ? "YOLO mode allowed (default)" : "YOLO mode disabled: sessions ask for approval"}
      </label>
    </div>}
  </>
}

function HarnessToggles({ scope, onChanged }: { scope?: HarnessRoleScope; onChanged: () => Promise<void> }) {
  const load = React.useCallback(() => api.harnessSettings(scope), [scope])
  const { data, setData, error } = useLoad(load)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const [editing, setEditing] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState("")
  const rows = data?.harnesses ?? []
  const enabledCount = rows.filter(harness => !harness.disabled).length
  const editingRow = rows.find(harness => harness.id === editing)

  async function toggle(id: string, disabled: boolean) {
    if (!data) return
    const next = disabled ? [...data.disabledHarnessIds, id] : data.disabledHarnessIds.filter(value => value !== id)
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      await saveAndRefreshCatalog(
        () => api.saveHarnessSettings(next, scope),
        setData, onChanged,
      )
      setSaved(true)
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  function openEditor(harness: { id: string; settings: Record<string, unknown> | null }) {
    setSaveError(""); setSaved(false)
    setEditing(harness.id)
    setDraft(JSON.stringify(harness.settings ?? {}, null, 2))
  }

  async function saveSettings(settings: Record<string, unknown> | null, harnessId = editing) {
    if (!harnessId) return
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      await api.saveHarnessConfig(harnessId, settings)
      setData(await load())
      if (harnessId === editing) setEditing(null)
      setSaved(true)
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  const validation = React.useMemo((): { error: string; settings?: undefined } | { error?: undefined; settings: Record<string, unknown> } => {
    let parsed: unknown
    try { parsed = JSON.parse(draft.trim() || "{}") } catch (err) {
      return { error: err instanceof SyntaxError ? `Not valid JSON: ${err.message}` : "Not valid JSON." }
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { error: "Settings must be a JSON object, like { \"extraKnownMarketplaces\": … }." }
    }
    return { settings: parsed as Record<string, unknown> }
  }, [draft])
  const draftKeys = validation.settings ? Object.keys(validation.settings) : []

  function submitDraft() {
    if (!validation.settings) return
    void saveSettings(draftKeys.length ? validation.settings : null)
  }

  return <>
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading harnesses…</p>}
    {data && <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Harness</th><th>Status</th>{!scope && <th>Settings</th>}</tr></thead>
        <tbody>{rows.map(harness => {
          const lastEnabled = !harness.disabled && enabledCount === 1
          const configured = harness.settings && Object.keys(harness.settings).length > 0
          return <tr key={harness.id} className={harness.disabled ? "settings-disabled" : undefined}>
            <td><div className="settings-person"><HarnessLogo harnessId={harness.id} label={`${harness.name} logo`} size={18} />
              <span><strong>{harness.name}</strong><small>{harness.description}</small></span></div></td>
            <td>
              <label className="management-check" title={lastEnabled ? "At least one harness must stay enabled." : undefined}>
                <input type="checkbox" checked={!harness.disabled} disabled={busy || lastEnabled || harness.inherited}
                  aria-label={`Enable ${harness.name}`} onChange={event => void toggle(harness.id, !event.target.checked)} />
                {harness.inherited ? "Disabled globally" : harness.disabled ? "Disabled" : "Enabled"}
              </label>
            </td>
            {!scope && <td>
              {harness.settingsFile ? <div className="settings-person">
                <Button variant="outline" size="sm" disabled={busy} onClick={() => openEditor(harness)}>
                  {configured ? "Edit settings" : "Add settings"}
                </Button>
                {configured && <small className="management-muted">Customized</small>}
              </div> : configured ? <div className="settings-person">
                <Button variant="destructive" size="sm" disabled={busy} onClick={() => void saveSettings(null, harness.id)}>
                  Remove settings
                </Button>
                <small className="management-muted">No longer applied</small>
              </div> : <small className="management-muted">Not configurable yet</small>}
            </td>}
          </tr>
        })}</tbody>
      </table>
    </div>}
    {!scope && editingRow && <div className="settings-card">
      <PanelHeader title={`${editingRow.name} settings`}
        description={`This JSON object is merged into ${editingRow.settingsFile} in every sandbox workspace before ${editingRow.name} starts, on top of whatever the repository already has there. Nested objects merge; lists and values you set here win.`} />
      <Field label={`Settings JSON — merged into ${editingRow.settingsFile}`}>
        <textarea rows={12} value={draft} spellCheck={false}
          aria-label={`${editingRow.name} settings JSON`} disabled={busy}
          aria-invalid={Boolean(validation.error)}
          onChange={event => setDraft(event.target.value)} />
      </Field>
      <p role="status" className="management-muted">
        {validation.error ? validation.error
          : draftKeys.length === 0 ? "Empty object — saving removes the customization."
          : `Valid JSON. Saving applies ${draftKeys.length === 1 ? "1 setting" : `${draftKeys.length} settings`} (${draftKeys.join(", ")}) to every new ${editingRow.name} turn.`}
      </p>
      <div className="management-actions">
        <Button disabled={busy || Boolean(validation.error)} onClick={submitDraft}>{busy ? "Saving…" : "Save settings"}</Button>
        <Button variant="outline" disabled={busy || Boolean(validation.error)}
          onClick={() => setDraft(JSON.stringify(validation.settings ?? {}, null, 2))}>Format</Button>
        <Button variant="outline" disabled={busy} onClick={() => { setEditing(null); setSaveError("") }}>Cancel</Button>
        <Button variant="destructive" disabled={busy || !editingRow.settings} onClick={() => void saveSettings(null)}>Remove</Button>
      </div>
    </div>}
    <span role="status" className="management-muted">{saved ? "Harness settings saved. New turns pick up changes; existing sessions on a disabled harness can no longer run turns." : ""}</span>
  </>
}

function TeamsSettings({ onAliasSaved }: { onAliasSaved: (team: Pick<TeamSummary, "id" | "alias">) => void }) {
  const { data, error, refresh } = useLoad(api.listTeams)
  const teams = data?.teams ?? []
  return <section className="settings-section">
    <PanelHeader title="Teams"
      description="Give each team a readable alias. People see the alias wherever Commit shows their team; the team ID stays the identifier." />
    {error && <ErrorNotice>{error}<Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>}
    {data && !teams.length && <EmptyState icon={Tag} title="No teams yet"
      description="Teams appear here once a user belongs to one, from SSO or from the Users page." />}
    {teams.length > 0 && <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Alias</th><th>Team ID</th><th>Members</th></tr></thead>
        <tbody>{teams.map(team => <TeamAliasRow key={team.id} team={team} onSaved={saved => {
          onAliasSaved(saved)
          return refresh()
        }} />)}</tbody>
      </table>
    </div>}
  </section>
}

function TeamAliasRow({ team, onSaved }: { team: TeamSummary; onSaved: (saved: Pick<TeamSummary, "id" | "alias">) => Promise<void> }) {
  const [alias, setAlias] = React.useState(team.alias ?? "")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const changed = alias.trim() !== (team.alias ?? "")
  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!changed || busy) return
    setBusy(true); setError("")
    try {
      const { team: saved } = await api.saveTeamAlias(team.id, alias.trim() || null)
      await onSaved(saved)
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <tr>
    <td>
      <form className="settings-alias-form" onSubmit={save}>
        <input className="management-input" aria-label={`Alias for ${team.id}`} value={alias} maxLength={120}
          placeholder="No alias — shows the team ID" onChange={event => { setAlias(event.target.value); setError("") }} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !changed}>{busy ? "Saving…" : "Save"}</Button>
      </form>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </td>
    <td className="settings-mono-cell">{team.id}</td>
    <td className="settings-muted-cell">{team.memberCount}</td>
  </tr>
}

function TelemetrySettings() {
  const { data, setData, error } = useLoad(api.telemetrySettings)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")

  async function toggle(enabled: boolean) {
    setBusy(true); setSaveError("")
    try { setData(await api.saveTelemetrySettings(enabled)) } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <section className="settings-section">
    <PanelHeader title="Telemetry"
      description="Once a day, Moyai sends LiteLLM an anonymous count of how much this deployment uses the AI gateway, MCP gateway and skills. It never sends prompts, code, names, emails, repositories, MCP server names or skill names. Nothing is sent during the first 24 hours after install." />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading telemetry settings…</p>}
    {data && <div className="settings-card">
      <label className="management-check">
        <input type="checkbox" checked={data.enabled} disabled={busy} aria-label="Send anonymous usage telemetry"
          onChange={event => void toggle(event.target.checked)} />
        {!data.enabled ? "Telemetry is off" : data.available ? "Sending anonymous usage telemetry" : "Telemetry is on"}
      </label>
      {!data.available && <p className="management-muted">This deployment doesn't send telemetry because Moyai isn't using its own database (DATABASE_URL).</p>}
    </div>}
  </section>
}

function SessionDefaultsSettings({ harnesses, models, modelsError, onSave }: {
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsError: string
  onSave: () => Promise<void>
}) {
  const { data, setData, error } = useLoad(api.sessionDefaults)
  const [draft, setDraft] = React.useState<Partial<Pick<SessionDefaultsView, "harnessId" | "modelId">>>({})
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)

  function edit(next: typeof draft) {
    setDraft({ ...draft, ...next })
    setSaved(false)
  }

  async function save(input: typeof draft) {
    setBusy(true)
    setSaveError("")
    setSaved(false)
    try {
      await saveAndRefreshCatalog(() => api.saveSessionDefaults(input), next => {
        setData(next)
        setDraft({})
      }, onSave)
      setSaved(true)
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  const modelOptions = models.map(({ id, isAutoRouter }) => ({ value: id, label: isAutoRouter ? `${id} (auto router)` : id }))
  if (data?.modelId && !models.some(model => model.id === data.modelId)) {
    modelOptions.push({ value: data.modelId, label: data.modelId + " (unavailable)" })
  }

  return <div className="settings-section-group">
    <h3 className="settings-subheading">Session defaults</h3>
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {data && <form className="settings-card" onSubmit={event => { event.preventDefault(); void save(draft) }}>
      <div className="settings-card-body">
        <p className="management-muted">Choose the organization’s default harness and model for new sessions. Personal defaults and available recent model picks can override these settings.</p>
        {modelsError && <ErrorNotice>{modelsError}</ErrorNotice>}
        <div className="settings-form-grid">
          <Field label="Default harness">
            <SearchSelect label="Default harness" value={(draft.harnessId === undefined ? data.harnessId : draft.harnessId) ?? ""}
              disabled={busy} onChange={harnessId => edit({ harnessId })}
              options={[{ value: "", label: "Automatic (based on model)" },
                ...harnesses.map(harness => ({ value: harness.id, label: harness.name, icon: <HarnessLogo harnessId={harness.id} size={15} /> }))]} />
          </Field>
          <Field label="Default model">
            <SearchSelect label="Default model" value={(draft.modelId === undefined ? data.modelId : draft.modelId) ?? ""}
              disabled={busy} onChange={modelId => edit({ modelId })}
              options={[{ value: "", label: "Deployment default (" + data.fallback.modelId + ")" }, ...modelOptions]} />
          </Field>
        </div>
      </div>
      <footer className="settings-card-footer">
        <span role="status" className="management-muted">{saved ? "Session defaults saved." : ""}</span>
        <Button type="submit" disabled={busy || !Object.keys(draft).length}>Save changes</Button>
        <Button type="button" variant="outline" disabled={busy || (!data.harnessId && !data.modelId && !Object.keys(draft).length)}
          onClick={() => void save({ harnessId: null, modelId: null })}>Reset to deployment defaults</Button>
      </footer>
    </form>}
  </div>
}

const FEEDBACK_STATUS_LABEL: Record<FeedbackStatus, string> = { new: "New", triaged: "Triaged", exported: "Exported", resolved: "Resolved" }
const feedbackStatuses = (["new", "triaged", "exported", "resolved"] as const).map(value => ({ value, label: FEEDBACK_STATUS_LABEL[value] }))

function reportedAt(createdAt: string) {
  return new Date(createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

function FeedbackSettings() {
  const { data, setData, error } = useLoad(api.listFeedback)
  const [actionError, setActionError] = React.useState("")
  const rows = data?.feedback ?? []

  async function change(id: string, status: FeedbackStatus) {
    setActionError("")
    try {
      const { feedback } = await api.updateFeedback(id, status)
      setData(current => current && {
        feedback: current.feedback.map(row => row.id === feedback.id ? feedback : row),
      })
    } catch (err) { setActionError(errorMessage(err)) }
  }

  return <section className="settings-section">
    <PanelHeader title="Feedback"
      description="Sessions people flagged with /flag, each frozen with what the reporter expected. Download a report as a Harbor bundle to rerun it as an eval." />
    {(error || actionError) && <ErrorNotice>{error || actionError}</ErrorNotice>}
    {data && !rows.length && <EmptyState icon={MessageSquareWarning} title="No feedback yet"
      description="When a session goes wrong, send /flag <what you expected> in the session or in its Slack thread." />}
    {rows.length > 0 && <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Session</th><th>What was expected</th><th>Reported by</th><th>When</th><th>Status</th><th><span className="sr-only">Export</span></th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <td><div className="settings-person"><span>
            <strong>{row.sessionTitle || row.sessionId}</strong>
            <small>via {row.surface === "slack" ? "Slack" : "web"} · {row.snapshotSeq} events</small>
          </span></div></td>
          <td className="settings-feedback-cell" title={row.expectations}>
            <span className="settings-feedback-expectations">{row.expectations}</span>
          </td>
          <td className="settings-mono-cell">{row.reporter}</td>
          <td className="settings-muted-cell">{reportedAt(row.createdAt)}</td>
          <td>
            <SearchSelect<FeedbackStatus> compact label={`Status for ${row.sessionTitle || row.id}`} value={row.status}
              options={feedbackStatuses} onChange={status => void change(row.id, status)} />
          </td>
          <td className="settings-actions-cell">
            <Button asChild variant="outline" size="sm">
              <a href={`/api/admin/feedback/${encodeURIComponent(row.id)}/bundle`} download><Download size={14} /> Harbor bundle</a>
            </Button>
          </td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>
}

function PersonalGateway({ accountId }: { accountId: string }) {
  const { data, error } = useLoad(api.personalGateway)
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState("")
  const [key, setKey] = React.useState("")
  if (error) return <ErrorNotice>{error}</ErrorNotice>
  if (!data?.enabled) return null
  const change = async (value?: string) => {
    setBusy(true)
    setProblem("")
    try {
      await api.changeGatewayKey(accountId, data.revision, value)
      // Drop all catalog and session data associated with the previous key.
      window.location.reload()
    } catch (e) {
      setProblem(errorMessage(e))
      setBusy(false)
    }
  }
  return <section className="settings-section">
    <PanelHeader title="Personal virtual key">
      {data.connected && <span className="management-status active">Key saved</span>}
    </PanelHeader>
    <form className="settings-card" onSubmit={event => {
      event.preventDefault()
      if (key.trim()) void change(key.trim())
    }}>
      <div className="settings-card-body">
        <Field label="LiteLLM virtual key" hint={"Used only for your account on " + data.url + ". Use a personal key, never the gateway master key."}>
          <input type="password" required autoComplete="new-password" value={key} onChange={e => setKey(e.target.value)} />
        </Field>
        {problem && <ErrorNotice>{problem}</ErrorNotice>}
      </div>
      <footer className="settings-card-footer">
        {data.connected && <Button type="button" variant="outline" disabled={busy} onClick={() => void change()}>Disconnect</Button>}
        <Button type="submit" disabled={busy || !key.trim()}>{busy ? "Checking…" : data.connected ? "Replace key" : "Connect"}</Button>
      </footer>
    </form>
  </section>
}

function GatewaySettings({ accountId, onSave, signedInWithSso }: {
  accountId: string
  onSave: (settings: GatewaySettingsView) => void
  signedInWithSso: boolean
}) {
  const { data: settings, setData, error } = useLoad<GatewaySettingsView>(api.gatewaySettings)
  const [saved, setSaved] = React.useState(false)
  return <section className="settings-section">
    <PanelHeader title="AI Gateway">
      {settings?.url && <span className="management-status active">Configured</span>}
    </PanelHeader>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {settings?.method === "personal-key" && !signedInWithSso && <PersonalGateway accountId={accountId} key={settings.updatedAt} />}
    {settings && <GatewaySettingsForm key={settings.updatedAt ?? "new"} settings={settings} signedInWithSso={signedInWithSso}
      saved={saved} onEdit={() => setSaved(false)} onSave={next => { setData(next); setSaved(true); onSave(next) }} />}
    <GatewayOptionsCard showLoginRegistration={false} />
  </section>
}

function GatewaySettingsForm({ settings, signedInWithSso, saved, onEdit, onSave }: {
  settings: GatewaySettingsView
  signedInWithSso: boolean
  saved: boolean
  onEdit: () => void
  onSave: (settings: GatewaySettingsView) => void
}) {
  const [method, setMethod] = React.useState<GatewayAuthMethod>(settings.method)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [status, setStatus] = React.useState("")

  async function testSavedConnection() {
    setBusy(true); setError(""); setStatus("")
    try {
      const { modelCount } = await api.testGateway()
      setStatus(`Connected. Found ${modelCount} ${modelCount === 1 ? "model" : "models"}.`)
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const input: GatewaySettingsInput = {
      method,
      url: String(form.get("url")).trim(),
      ...(method === "service-account" && { token: String(form.get("token")).trim() || undefined }),
    }
    setBusy(true); setError(""); setStatus(""); onEdit()
    try {
      onSave(await api.saveGateway(input))
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <form className="settings-card" onSubmit={submit} onChange={() => { setStatus(""); setError(""); onEdit() }}>
    <div className="settings-card-body">
      <p className="management-muted">Connect LiteLLM for models and MCP tools. Changing the gateway URL or authentication method requires SSO users to sign in again.</p>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="settings-form-grid">
        <Field label="Gateway URL">
          <input className="management-input" name="url" type="url" required defaultValue={settings.url} placeholder="https://gateway.example.com" />
        </Field>
        <Field label="Authentication method">
          <select className="management-input" value={method} onChange={event => setMethod(event.target.value as GatewayAuthMethod)}>
            <option value="personal-key">Personal virtual keys</option>
            <option value="service-account">Service account token</option>
            <option value="token-exchange">Token exchange</option>
          </select>
        </Field>
        {method === "service-account" && <Field label="Service account token" hint={
          settings.hasToken ? "Leave blank to keep the saved token for this URL. Everyone uses this token's gateway permissions." : "Everyone uses this token's gateway permissions."
        }>
          <input className="management-input" name="token" type="password" autoComplete="new-password" required={!settings.hasToken} />
        </Field>}
      </div>
      {method === "personal-key" && <p className="management-muted">
        Each user signs in with a password and adds a LiteLLM virtual key in Settings → Profile. Use HTTPS to protect keys in transit.
      </p>}
      {method === "token-exchange" && <p className="management-muted">
        Commit sends each user's identity provider token directly to LiteLLM. Configure Single sign-on first, save the gateway settings,
        then sign in with SSO to test. Password accounts cannot use this method.
      </p>}
    </div>
    <footer className="settings-card-footer">
      <span role="status" className="management-muted">{status || (saved ? "Gateway settings saved." : "")}</span>
      <Button type="submit" disabled={busy}>Save changes</Button>
      {settings.method !== "personal-key" && <Button type="button" variant="outline" onClick={testSavedConnection}
        disabled={busy || !settings.url || (settings.method === "token-exchange" && !signedInWithSso)}>Test saved connection</Button>}
    </footer>
  </form>
}

function SsoSettings() {
  const { data: settings, setData, error } = useLoad<SsoSettingsView>(api.ssoSettings)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState("")
  const [confirmRemove, setConfirmRemove] = React.useState(false)
  const [removeError, setRemoveError] = React.useState("")
  const [editing, setEditing] = React.useState(false)

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const text = (key: string) => String(form.get(key) ?? "").trim()
    setBusy(true); setSaveError(""); setSaved("")
    try {
      setData(await api.saveSso({
        issuer: text("issuer"), clientId: text("clientId"), clientSecret: text("clientSecret") || undefined,
        removeClientSecret: form.get("removeClientSecret") === "on",
        teamClaim: text("teamClaim"), scopes: text("scopes"), audience: text("audience"),
      }))
      setSaved("Single sign-on is ready. People who open Commit now go straight to your identity provider.")
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  async function remove() {
    setBusy(true); setRemoveError("")
    try { setData(await api.clearSso()); setConfirmRemove(false); setSaved(""); setEditing(false) } catch (err) { setRemoveError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <section className="settings-section">
    <PanelHeader title="Single sign-on">
      {settings?.configured && <span className="management-status active">Enabled</span>}
    </PanelHeader>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {settings && !settings.configured && !editing && <EmptyState icon={KeyRound} title="No SSO connection yet"
      description="Connect an OIDC identity provider so your team can sign in with their work accounts. Password accounts keep working.">
      <Button onClick={() => setEditing(true)}><Plus size={14} /> Set up SSO</Button>
    </EmptyState>}
    {settings && (settings.configured || editing) && <>
      <div className="settings-card">
        <div className="settings-card-body">
          <p className="management-muted">Use the authorization code flow in your OIDC app.</p>
          <CopyValue label="Sign-in redirect URI" value={settings.callbackUrl} />
        </div>
      </div>
      <form className="settings-card" onSubmit={save} key={settings.updatedAt ?? "new"}>
        <div className="settings-card-body">
          {saveError && <ErrorNotice>{saveError}</ErrorNotice>}
          <div className="settings-form-grid">
            <Field label="Issuer URL">
              <input className="management-input" name="issuer" type="url" required defaultValue={settings.issuer} />
            </Field>
            <Field label="Client ID"><input className="management-input" name="clientId" required defaultValue={settings.clientId} autoComplete="off" /></Field>
            <div><Field label="Client secret" hint={settings.hasClientSecret ? "Saved. Leave blank to keep it." : "Leave blank for a public client that uses PKCE only."}>
              <input className="management-input" name="clientSecret" type="password" autoComplete="off" placeholder={settings.hasClientSecret ? "••••••••••••" : ""} />
            </Field>
              {settings.hasClientSecret && <label className="management-check"><input type="checkbox" name="removeClientSecret" /> Remove the saved secret</label>}
            </div>
            <Field label="Team claim" hint="Your identity provider must include this claim in the ID token with the LiteLLM team ID.">
              <input className="management-input" name="teamClaim" defaultValue={settings.teamClaim} required />
            </Field>
          </div>
          <details className="management-details">
            <summary>Advanced</summary>
            <div className="settings-form-grid">
              <Field label="Scopes"><input className="management-input" name="scopes" defaultValue={settings.scopes} /></Field>
              <Field label="Audience" hint="Only needed when your gateway expects a specific audience."><input className="management-input" name="audience" defaultValue={settings.audience} /></Field>
            </div>
          </details>
        </div>
        <footer className="settings-card-footer">
          <span role="status" className="management-muted">{saved}</span>
          {!settings.configured && <Button type="button" variant="outline" disabled={busy} onClick={() => { setEditing(false); setSaveError("") }}>Cancel</Button>}
          {settings.configured && <Button type="button" variant="outline" disabled={busy} onClick={() => { setRemoveError(""); setConfirmRemove(true) }}>Turn off SSO</Button>}
          <Button type="submit" disabled={busy}>{busy ? "Checking…" : settings.configured ? "Save changes" : "Enable SSO"}</Button>
        </footer>
      </form>
    </>}
    {confirmRemove && <ManagementDialog open onOpenChange={open => { if (!open && !busy) setConfirmRemove(false) }} title="Turn off single sign-on?"
      description="People who use SSO are signed out and can no longer sign in until you turn it back on. Password accounts keep working."
      footer={<><Button variant="outline" disabled={busy} onClick={() => setConfirmRemove(false)}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={() => void remove()}>Turn off SSO</Button></>}>
      {removeError ? <ErrorNotice>{removeError}</ErrorNotice> : <p className="management-muted">Your saved settings are removed.</p>}
    </ManagementDialog>}
  </section>
}
