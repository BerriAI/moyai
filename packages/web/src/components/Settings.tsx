import React from "react"
import { DropdownMenu, Tabs } from "radix-ui"
import { BarChart3, Blocks, Check, Cpu, KeyRound, Minus, MoreHorizontal, Plug, Plus, Server, Shield, ShieldCheck, SlidersHorizontal, Tag, UserRound, Users, UsersRound, type LucideIcon } from "lucide-react"
import type { GatewayAuthMethod, GatewaySettingsInput, GatewaySettingsView, HarnessEntry, MoyaiUser, SessionProfiles, TeamSummary, TeamView, UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem, type SessionDefaults, type SessionDefaultsView } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage, useLoad } from "./ManagementUI"
import { Initials } from "../brand"
import { SidebarPane } from "./Sidebar"
import { HarnessLogo } from "./HarnessLogo"
import { HarnessSettings } from "./HarnessSettings"
import { ProfilesSettings } from "./ProfilesSettings"
import { PersonalSessionDefaults } from "./PersonalSessionDefaults"
import { OrganizationInstructions, PersonalResponsePreferences, TeamInstructions } from "./ResponsePreferences"
import { SearchSelect } from "./SearchSelect"
import { WorkloadIdentitySettings } from "./WorkloadIdentitySettings"
import { SessionExecutionSettings } from "./SessionExecutionSettings"
import { GatewayOptionsCard } from "./GatewayOptionsCard"
import { SsoSettings } from "./SsoSettings"
import { PostHogSettings } from "./PostHogSettings"
import { teamAliasFor, teamLabel, userSearchText } from "../teamDisplay"
import { saveAndRefreshCatalog } from "../catalogRefresh"
import { personalSecretNamesLoader, savePersonalSecret } from "../personalSecrets"
import { resolveSettingsSection, type PeopleAccessTab, type SettingsSection } from "../appRoute"
import "./settings.css"

const UsageAnalyticsPanel = React.lazy(() => import("./UsageAnalyticsPanel"))

const ROLE_LABEL: Record<UserRole, string> = { admin: "Admin", member: "Member" }
const roles = (["member", "admin"] as const).map(value => ({ value, label: ROLE_LABEL[value] }))
type SettingsNavItem = [SettingsSection, string, LucideIcon]

export default function Settings({ account, onAccountChange, section, peopleTab, onSelectSection, onReplaceSection, connections, collapsed, onGatewayChange, harnesses, defaults, defaultLoading, defaultError, models, modelsError, modelLoadFailed, profiles, profileError, onProfilesChange, onRetryProfiles, onCatalogChange, onOpenSession }: {
  account?: GatewayAccount
  onAccountChange: AccountUpdate
  onGatewayChange: (settings: GatewaySettingsView) => void
  harnesses: HarnessEntry[]
  defaults?: SessionDefaults
  defaultLoading: boolean
  defaultError: boolean
  models: ModelItem[]
  modelsError: string
  modelLoadFailed: boolean
  profiles?: SessionProfiles
  profileError: string
  onProfilesChange: (profiles: SessionProfiles) => void
  onRetryProfiles: () => void
  onCatalogChange: () => Promise<void>
  onOpenSession: (sessionId: string) => void
  collapsed: boolean
  section: SettingsSection
  peopleTab?: PeopleAccessTab
  onSelectSection: (section: SettingsSection, peopleTab?: PeopleAccessTab) => void
  onReplaceSection: (section: SettingsSection) => void
  connections?: React.ReactNode
}) {
  const admin = account?.role === "admin"
  const directory = account?.mode !== "dev"
  const passwordAccounts = account?.mode === "accounts" || account?.mode === "litellm"
  const organization: SettingsNavItem[] = [
    ["usage", "Usage", BarChart3],
    ["gateway", "AI Gateway", Server],
    ["harnesses", "Harnesses", Blocks],
    ["session-execution", "Session execution", Cpu],
    ["connections", "Connections", Plug],
    ["security-privacy", "Security & privacy", Shield],
  ]
  const groups: Array<{ label: string; items: SettingsNavItem[] }> = [
    { label: "Account", items: [
      ["profile", "Profile", UserRound], ["session-preferences", "Session preferences", SlidersHorizontal], ["personal-credentials", "Personal credentials", KeyRound],
      ...(!admin ? [["usage", "Usage", BarChart3], ["connections", "Connections", Plug]] as SettingsNavItem[] : []),
    ] },
    ...(directory ? [{ label: "Team", items: [["people-and-access", "People & access", UsersRound]] as SettingsNavItem[] }] : []),
    ...(admin ? [{ label: "Organization", items: organization }] : []),
  ]
  const visible = groups.flatMap(group => group.items.map(([id]) => id))
  const active = resolveSettingsSection(section, visible)
  const peopleTabs: Array<{ id: PeopleAccessTab; label: string }> = []
  if (admin) peopleTabs.push({ id: "users", label: "Users" })
  peopleTabs.push({ id: "team-members", label: "Team members" })
  if (admin) peopleTabs.push({ id: "teams", label: "Teams" })
  peopleTabs.push({ id: "roles", label: "Roles & permissions" })
  if (admin && account?.mode === "accounts") peopleTabs.push({ id: "sso", label: "Single sign-on" })
  const selectedPeopleTab = peopleTabs.find(({ id }) => id === peopleTab)?.id ?? peopleTabs[0].id
  React.useLayoutEffect(() => {
    if (active !== section ||
      (active === "people-and-access" && peopleTab && selectedPeopleTab !== peopleTab)) onReplaceSection(active)
  }, [active, onReplaceSection, peopleTab, section, selectedPeopleTab])
  return <div className="settings-layout">
    <SidebarPane title="Settings" className={collapsed ? "settings-nav collapsed" : "settings-nav"} header={<h2>Settings</h2>}>
      {groups.map(group => <div key={group.label} className="settings-nav-group" role="group" aria-label={group.label}>
        {groups.length > 1 && <h3>{group.label}</h3>}
        {group.items.map(([id, label, Icon]) => <button key={id} className="sidebar-link" type="button" aria-current={active === id ? "page" : undefined} onClick={() => {
          if (id !== "people-and-access" || active !== id) onSelectSection(id)
        }}>
          <Icon size={16} />{label}
        </button>)}
      </div>)}
    </SidebarPane>
    <div className="management-panel" key={active}>
      <div className={active === "usage" ? "panel-content settings-content settings-content-wide" : "panel-content settings-content"}>
        {active === "profile" && <ProfileSettings account={account} onAccountChange={onAccountChange} />}
        {active === "profile" && account && <PersonalResponsePreferences key={"preferences:" + account.id} account={account} onAccountChange={onAccountChange} />}
        {active === "personal-credentials" && <>
          <PanelHeader title="Personal credentials" description="Only you can use these credentials in Moyai." />
          <PersonalSecrets />
          {account?.personalGateway && <PersonalGateway key={account.id} accountId={account.id} />}
        </>}
        {active === "session-preferences" && <div className="settings-section">
          <PanelHeader title="Session preferences" />
          {account && <PersonalSessionDefaults key={account.id} account={account} onAccountChange={onAccountChange}
            harnesses={harnesses} defaults={defaults} defaultLoading={defaultLoading} defaultError={defaultError}
            models={models} modelLoadFailed={modelLoadFailed} profiles={profiles} profileError={profileError} />}
          <ProfilesSettings profiles={profiles} loadError={profileError} onChanged={onProfilesChange}
            onRetry={onRetryProfiles} harnesses={harnesses} models={models} modelsError={modelsError} />
        </div>}
        {active === "usage" && (
          <React.Suspense fallback={<p role="status">Loading usage analytics…</p>}>
            <UsageAnalyticsPanel onOpenSession={onOpenSession} />
          </React.Suspense>
        )}
        {active === "people-and-access" && <Tabs.Root className="settings-section" value={selectedPeopleTab} activationMode="manual"
          onValueChange={value => {
            const tab = peopleTabs.find(({ id }) => id === value)
            if (tab) onSelectSection("people-and-access", tab.id)
          }}>
          <PanelHeader title="People & access" />
          <Tabs.List aria-label="People & access" className="settings-people-tabs">
            {peopleTabs.map(({ id, label }) => <Tabs.Trigger key={id} value={id}>{label}</Tabs.Trigger>)}
          </Tabs.List>
          {peopleTabs.map(({ id: tab }) => tab === "sso" ? <SsoTab key={tab} selected={selectedPeopleTab === tab} />
            : <Tabs.Content key={tab} value={tab} className="settings-people-panel">
            {tab === "users" && <UsersSettings currentUserId={account?.directoryId ?? account?.subject ?? account?.id} passwordAccounts={passwordAccounts} />}
            {tab === "team-members" && <TeamSettings />}
            {tab === "teams" && <TeamsSettings onAliasSaved={({ id, alias }) => {
              if (id === account?.teamId) onAccountChange({ teamAlias: alias })
            }} />}
            {tab === "roles" && <RolesSettings />}
          </Tabs.Content>)}
        </Tabs.Root>}
        {active === "gateway" && admin && (
          account?.mode === "accounts"
            ? <GatewaySettings onSave={onGatewayChange} signedInWithSso={account.signIn === "sso"} />
            : <section className="settings-section">
                <PanelHeader title="AI Gateway"
                  description={account?.mode === "litellm"
                    ? "Configure LiteLLM request tags and static OAuth login registration for this deployment."
                    : "Configure LiteLLM request tags for this deployment."} />
                <GatewayOptionsCard showLoginRegistration={account?.mode === "litellm"} />
              </section>
        )}
        {active === "harnesses" && admin && <HarnessSettings directory={directory} onChanged={onCatalogChange}
          defaults={<><SessionDefaultsSettings harnesses={harnesses} models={models} modelsError={modelsError} onSave={onCatalogChange} /><OrganizationInstructions /></>} />}
        {active === "session-execution" && admin && <SessionExecutionSettings />}
        {active === "connections" && connections}
        {active === "security-privacy" && admin && <>
          <PanelHeader title="Security & privacy" description="Manage your organization’s shared credentials and cloud access." />
          {(passwordAccounts || account?.mode === "proxy") && <OnePasswordSettings />}
          <WorkloadIdentitySettings />
          {directory && <TelemetrySettings />}
          <PostHogSettings />
        </>}
      </div>
    </div>
  </div>
}

function SsoTab({ selected }: { selected: boolean }) {
  const [visited, setVisited] = React.useState(selected)
  React.useEffect(() => {
    if (selected) setVisited(true)
  }, [selected])
  return <Tabs.Content value="sso" className="settings-people-panel" forceMount={visited || undefined} hidden={!selected}>
    <SsoSettings active={selected} />
  </Tabs.Content>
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
    <PanelHeader as="h2" title="Shared 1Password vaults" description="Only admins can connect vaults. Everyone in your organization can use all items in the connected vaults in chat.">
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
    <PanelHeader as="h2" title="Session secrets" description="Your secrets are available only in turns you start, as MOYAI_SECRET_<NAME>. Saved values cannot be viewed." />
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
    <PanelHeader as="h2" title="Team members">{team?.id && <span className="management-muted">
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
  ["Connect Slack and Microsoft Teams workspace bots", false],
]

function RolesSettings() {
  return <section className="settings-section">
    <PanelHeader as="h2" title="Roles & permissions" description="New SSO users join as members. If there’s no admin, the first user becomes one." />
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
    <PanelHeader as="h2" title="Users" description="SSO adds people to their LiteLLM team automatically.">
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

function TeamsSettings({ onAliasSaved }: { onAliasSaved: (team: Pick<TeamSummary, "id" | "alias">) => void }) {
  const { data, setData, error, refresh } = useLoad(api.listTeams)
  const teams = data?.teams ?? []
  // Saves update the row from their own response, so a slow reload cannot put older text back.
  const patch = (saved: Pick<TeamSummary, "id"> & Partial<TeamSummary>) => setData(current => current && {
    teams: current.teams.map(team => team.id === saved.id ? { ...team, ...saved } : team),
  })
  return <section className="settings-section">
    <PanelHeader as="h2" title="Teams"
      description="Give each team a readable alias. People see the alias wherever Moyai shows their team; the team ID stays the identifier." />
    {error && <ErrorNotice>{error}<Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>}
    {data && !teams.length && <EmptyState icon={Tag} title="No teams yet"
      description="Teams appear here once a user belongs to one, from SSO or from the Users tab." />}
    {teams.length > 0 && <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Alias</th><th>Team ID</th><th>Members</th></tr></thead>
        <tbody>{teams.map(team => <TeamAliasRow key={team.id} team={team} onSaved={saved => {
          onAliasSaved(saved)
          patch(saved)
        }} />)}</tbody>
      </table>
    </div>}
    <TeamInstructions teams={teams} onSaved={patch} />
  </section>
}

function TeamAliasRow({ team, onSaved }: { team: TeamSummary; onSaved: (saved: Pick<TeamSummary, "id" | "alias">) => void }) {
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
    <PanelHeader as="h2" title="Telemetry"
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
    <h3 className="settings-subheading">Workspace session defaults</h3>
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {data && <form className="settings-card" onSubmit={event => { event.preventDefault(); void save(draft) }}>
      <div className="settings-card-body">
        <p className="management-muted">Choose the fallback harness and model for new sessions when someone hasn’t set an available personal default in Session preferences.</p>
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
        <span role="status" className="management-muted">{saved ? "Workspace session defaults saved." : ""}</span>
        <Button type="submit" disabled={busy || !Object.keys(draft).length}>Save changes</Button>
        <Button type="button" variant="outline" disabled={busy || (!data.harnessId && !data.modelId && !Object.keys(draft).length)}
          onClick={() => void save({ harnessId: null, modelId: null })}>Reset to deployment defaults</Button>
      </footer>
    </form>}
  </div>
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
    <PanelHeader as="h2" title="Personal virtual key">
      {data.connected && <span className="management-status active">Key saved</span>}
    </PanelHeader>
    <form className="settings-card" onSubmit={event => {
      event.preventDefault()
      if (key.trim()) void change(key.trim())
    }}>
      <div className="settings-card-body">
        <Field label="LiteLLM virtual key" hint={"Used only for your account on " + data.url + ". The saved key cannot be viewed. Use a personal key, never the gateway master key."}>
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

function GatewaySettings({ onSave, signedInWithSso }: {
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
        Each user signs in with a password and adds a LiteLLM virtual key in Settings → Personal credentials. Use HTTPS to protect keys in transit.
      </p>}
      {method === "token-exchange" && <p className="management-muted">
        Moyai sends each user's identity provider token directly to LiteLLM. Configure Single sign-on first, save the gateway settings,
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
