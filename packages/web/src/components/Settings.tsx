import React from "react"
import { DropdownMenu, Tabs } from "radix-ui"
import { BarChart3, Bell, Blocks, Check, Cpu, KeyRound, Minus, MoreHorizontal, Plug, Plus, Server, Shield, ShieldCheck, SlidersHorizontal, Tag, UserRound, Users, UsersRound, type LucideIcon } from "lucide-react"
import { BASELINE_PERMISSIONS, GRANTABLE_PERMISSIONS, PERMISSIONS, PERMISSION_GROUPS, isBuiltInRole, type GatewayAuthMethod, type GatewaySettingsInput, type GatewaySettingsView, type HarnessEntry, type MoyaiUser, type Permission, type RoleView, type SessionProfiles, type SsoSettingsView, type TeamSummary, type TeamView, type UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem, type SessionDefaults, type SessionDefaultsView } from "../v2-api"
import { modelAfterHarnessChange, modelLabel, modelsForHarness } from "../modelSelection"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, Select, errorMessage, useLoad } from "./ManagementUI"
import { Initials } from "../brand"
import { AccountAvatar } from "./AccountAvatar"
import { SidebarPane } from "./Sidebar"
import { HarnessLogo } from "./HarnessLogo"
import { ProfilesSettings } from "./ProfilesSettings"
import { PersonalSessionDefaults } from "./PersonalSessionDefaults"
import { OrganizationInstructions, PersonalResponsePreferences, TeamInstructions } from "./ResponsePreferences"
import { ModelLogo } from "./ModelLogo"
import { SearchSelect } from "./SearchSelect"
import { SecretList } from "./SecretList"
import { GatewayOptionsCard } from "./GatewayOptionsCard"
import { A2AGatewayCard } from "./A2AGatewayCard"
import { SsoSettings } from "./SsoSettings"
import { McpCallbackSettings } from "./McpCallbackSettings"
import { PostHogSettings } from "./PostHogSettings"
import { SpeechSettings } from "./SpeechSettings"
import { teamAliasFor, teamLabel, userSearchText } from "../teamDisplay"
import { saveAndRefreshCatalog } from "../catalogRefresh"
import { resolveSettingsSection, type PeopleAccessTab, type SettingsSection } from "../appRoute"
import { currentAppearance, setAppearance, subscribeAppearance, type Appearance } from "../appearance"
import { archiveAfterDays, setArchiveAfterDays, subscribeArchiveAfter, type ArchiveAfterDays } from "../archivePreference"
import { desktop } from "../desktop"
import { NotificationSettings } from "./NotificationSettings"
import { lazyChunk } from "../lazyChunk"
import "./settings.css"

// The Administration sections are most of the Settings code and members never open them, so each is its own
// chunk, as is the Usage dashboard. Profile then needs only its own part.
const UsageAnalyticsPanel = lazyChunk(() => import("./UsageAnalyticsPanel").then(module => module.default))
const SessionExecutionSettings = lazyChunk(() => import("./SessionExecutionSettings").then(module => module.SessionExecutionSettings))
const HarnessSettings = lazyChunk(() => import("./HarnessSettings").then(module => module.HarnessSettings))
const GatewayModelsCard = lazyChunk(() => import("./GatewayModelsCard").then(module => module.GatewayModelsCard))
const WorkloadIdentitySettings = lazyChunk(() => import("./WorkloadIdentitySettings").then(module => module.WorkloadIdentitySettings))
type SectionChunk = { load: () => Promise<unknown>; ready: () => boolean; preloadWhenIdle: () => () => void }
// Sections whose whole page is one chunk.
const sectionPages: Partial<Record<SettingsSection, SectionChunk>> = {
  usage: UsageAnalyticsPanel, "session-execution": SessionExecutionSettings, harnesses: HarnessSettings,
}
// Every section with code of its own. The last two draw the rest of their page without it.
const sectionChunks: Partial<Record<SettingsSection, SectionChunk>> = {
  ...sectionPages, gateway: GatewayModelsCard, "security-privacy": WorkloadIdentitySettings,
}
const sectionLoading = <p role="status">Loading settings…</p>

const BUILT_IN_ROLE_LABEL: Record<string, string> = { admin: "Admin", member: "Member" }

function roleLabel(role: string, roles?: RoleView[]): string {
  return roles?.find(entry => entry.id === role)?.name ?? BUILT_IN_ROLE_LABEL[role] ?? role
}

const loadRoles = () => api.listRoles().then(({ roles }) => roles)

interface RoleStarter {
  name: string
  description: string
  permissions: Permission[]
}

const ROLE_STARTERS: readonly RoleStarter[] = [
  { name: "Support engineer", description: "Sees workspace usage and renames teams.", permissions: ["usage.view-all", "teams.manage"] },
  { name: "IT administrator", description: "Manages users, teams, SSO, Slack, and GitHub.", permissions: ["users.manage", "teams.manage", "sso.manage", "slack.manage", "github.manage"] },
  { name: "Platform operator", description: "Configures harnesses, defaults, gateway, and cloud access.", permissions: ["harnesses.manage", "defaults.manage", "gateway.manage", "cloud.manage"] },
]

function canAuthorizeRole(roleId: string, roles: RoleView[] | undefined, held: readonly Permission[], isAdmin: boolean): boolean {
  if (roleId === "admin") return isAdmin
  const role = roles?.find(entry => entry.id === roleId)
  if (!role) return isAdmin || roleId === "member"
  return role.permissions.every(permission => held.includes(permission))
}
type SettingsNavItem = [SettingsSection, string, LucideIcon]

export default function Settings({ account, onAccountChange, section, peopleTab, onSelectSection, onReplaceSection, connections, collapsed, onGatewayChange, harnesses, defaults, defaultLoading, defaultError, models, modelsError, modelLoadFailed, profiles, profileError, onProfilesChange, onRetryProfiles, onCatalogChange, onModelsChange, onOpenSession, onSpeechChange }: {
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
  onModelsChange: () => Promise<void>
  /** An admin named a voice or dictation model. */
  onSpeechChange?: () => void
  collapsed: boolean
  section: SettingsSection
  peopleTab?: PeopleAccessTab
  onSelectSection: (section: SettingsSection, peopleTab?: PeopleAccessTab) => void
  onReplaceSection: (section: SettingsSection) => void
  connections?: React.ReactNode
}) {
  const admin = account?.role === "admin"
  // A different gateway serves different models, so the voice card reads them again after a save.
  const [gatewaySaves, setGatewaySaves] = React.useState(0)
  const held = account?.permissions ?? (admin ? PERMISSIONS.map(({ id }) => id) : [...BASELINE_PERMISSIONS])
  const canDo = (permission: Permission) => held.includes(permission)
  // Mirrors the server's usesDirectory: only these modes serve the directory APIs (users, teams, roles).
  const directory = account !== undefined && ["accounts", "litellm", "proxy"].includes(account.mode)
  const passwordAccounts = account?.mode === "accounts" || account?.mode === "litellm"
  // Role managers reach the Users tab to assign roles; every other user action needs users.manage.
  const canSeeUsers = canDo("users.manage") || canDo("roles.manage")
  const workspace: SettingsNavItem[] = [
    ["usage", "Usage", BarChart3], ["connections", "Connections", Plug],
  ]
  if (directory) workspace.unshift(["people-and-access", "People & access", UsersRound])
  // Surfaces without a grantable permission (organization instructions, session execution,
  // telemetry, PostHog) stay Admin-only, matching the server's fail-closed admin routes.
  const administration: SettingsNavItem[] = [
    ...(admin ? [["session-execution", "Session execution", Cpu] as SettingsNavItem] : []),
    ...(canDo("harnesses.manage") || canDo("defaults.manage") ? [["harnesses", "Harnesses", Blocks] as SettingsNavItem] : []),
    ...(canDo("gateway.manage") ? [["gateway", "AI Gateway", Server] as SettingsNavItem] : []),
    ...(admin || canDo("cloud.manage") ? [["security-privacy", "Security & privacy", Shield] as SettingsNavItem] : []),
  ]
  const groups: Array<{ label: string; items: SettingsNavItem[] }> = [
    { label: "Personal", items: [
      ["profile", "Profile", UserRound], ["session-preferences", "Session preferences", SlidersHorizontal], ["personal-credentials", "Personal credentials", KeyRound],
    ] },
    ...(desktop ? [{ label: "Desktop App", items: [["notifications", "Notifications", Bell] as SettingsNavItem] }] : []),
    { label: "Workspace", items: workspace },
    ...(administration.length ? [{ label: "Administration", items: administration }] : []),
  ]
  const items = groups.flatMap(group => group.items)
  const active = resolveSettingsSection(section, items.map(([id]) => id))
  const activeLabel = items.find(([id]) => id === active)?.[1]
  const peopleTabs: Array<{ id: PeopleAccessTab; label: string }> = []
  if (canSeeUsers) peopleTabs.push({ id: "users", label: "Users" })
  peopleTabs.push({ id: "team-members", label: "Team members" })
  if (canDo("teams.manage")) peopleTabs.push({ id: "teams", label: "Teams" })
  peopleTabs.push({ id: "roles", label: "Roles & permissions" })
  if (canDo("sso.manage") && account?.mode === "accounts") peopleTabs.push({ id: "sso", label: "Single sign-on" })
  const selectedPeopleTab = peopleTabs.find(({ id }) => id === peopleTab)?.id ?? peopleTabs[0].id
  const [usersRoleFilter, setUsersRoleFilter] = React.useState("")
  const refreshSignedInAccount = React.useCallback(async () => {
    try {
      const response = await fetch("/api/me")
      if (!response.ok) return
      const { user } = await response.json() as { user?: { role?: UserRole; permissions?: Permission[] } }
      if (user?.role) onAccountChange({ role: user.role, permissions: user.permissions })
    } catch { /* Keep current state if refresh fails. */ }
  }, [onAccountChange])
  const openUsersForRole = React.useCallback((roleId: string) => {
    setUsersRoleFilter(roleId)
    onSelectSection("people-and-access", "users")
  }, [onSelectSection])
  // Settings opened straight on a section that is one chunk waits for it here, behind the loading line that is
  // already showing, and then draws once. It is the section this account may open, so nobody waits for code they
  // cannot use. Switching sections later never waits here: that section shows its own loading line in the frame.
  const [opened] = React.useState(active)
  const openedPage = active === opened ? sectionPages[active] : undefined
  // Thrown rather than passed to React.use: use would also suspend for a moment on a chunk that is already here.
  if (openedPage && !openedPage.ready()) throw openedPage.load()
  // Once Settings is open the next tap is likely another section, so the ones this account can open are
  // fetched while the page is idle.
  const ahead = items.map(([id]) => id).filter(id => sectionChunks[id]).join(" ")
  React.useEffect(() => {
    const cancels = ahead.split(" ").map(id => sectionChunks[id as SettingsSection]?.preloadWhenIdle())
    return () => cancels.forEach(cancel => cancel?.())
  }, [ahead])
  React.useLayoutEffect(() => {
    if (active !== section ||
      (active === "people-and-access" && peopleTab && selectedPeopleTab !== peopleTab)) onReplaceSection(active)
  }, [active, onReplaceSection, peopleTab, section, selectedPeopleTab])
  return <div className="settings-layout">
    <SidebarPane title="Settings" className={collapsed ? "settings-nav collapsed" : "settings-nav"} header={<h2>Settings</h2>}>
      {groups.map(group => <div key={group.label} className="settings-nav-group" role="group" aria-label={group.label}>
        <h3>{group.label}</h3>
        {group.items.map(([id, label, Icon]) => <button key={id} className="sidebar-link" type="button" aria-current={active === id ? "page" : undefined} onClick={() => {
          if (id === "people-and-access") setUsersRoleFilter("")
          if (id !== "people-and-access" || active !== id) onSelectSection(id)
        }}>
          <Icon size={16} />{label}
        </button>)}
      </div>)}
    </SidebarPane>
    <header className="settings-mobile-header">
      <label>
        <span>Settings</span>
        <Select aria-label="Settings section" value={active} onChange={event => {
          const selected = items.find(([id]) => id === event.currentTarget.value)
          if (selected && selected[0] !== active) onSelectSection(selected[0])
        }}>
          {groups.map(group => <optgroup key={group.label} label={group.label}>
            {group.items.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </optgroup>)}
        </Select>
      </label>
    </header>
    <div className="management-panel" key={active}>
      <div className={active === "usage" || (active === "people-and-access" && selectedPeopleTab === "roles") ? "panel-content settings-content settings-content-wide" : "panel-content settings-content"}>
        <header className="settings-location">
          Settings <span aria-hidden="true">/</span> <span aria-current="page">{activeLabel}</span>
        </header>
        {active === "profile" && <ProfileSettings account={account} onAccountChange={onAccountChange} />}
        {active === "profile" && <AppearanceSettings />}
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
        {active === "notifications" && <NotificationSettings />}
        {active === "usage" && (
          <React.Suspense fallback={<p role="status">Loading usage analytics…</p>}>
            <UsageAnalyticsPanel onOpenSession={onOpenSession} gatewayUsageUrl={account?.usageUrl} />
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
            {tab === "users" && <UsersSettings currentUserId={account?.directoryId ?? account?.subject ?? account?.id}
              passwordAccounts={passwordAccounts} canManageUsers={canDo("users.manage")} canManageRoles={canDo("roles.manage")}
              isAdmin={admin} held={held} roleFilter={usersRoleFilter} onRoleFilterChange={setUsersRoleFilter}
              onPermissionsChanged={refreshSignedInAccount} />}
            {tab === "team-members" && <TeamSettings />}
            {tab === "teams" && <TeamsSettings onAliasSaved={({ id, alias }) => {
              if (id === account?.teamId) onAccountChange({ teamAlias: alias })
            }} />}
            {tab === "roles" && <RolesSettings canManage={canDo("roles.manage")} canSeeUsers={canSeeUsers} held={held}
              onOpenUsersForRole={openUsersForRole} onPermissionsChanged={refreshSignedInAccount} />}
          </Tabs.Content>)}
        </Tabs.Root>}
        {active === "gateway" && canDo("gateway.manage") && <>
          {account?.mode === "accounts"
            ? <GatewaySettings onSave={settings => { setGatewaySaves(saves => saves + 1); onGatewayChange(settings) }} signedInWithSso={account.signIn === "sso"} onModelsChange={onModelsChange} />
            : <section className="settings-section">
                <PanelHeader title="AI Gateway"
                  description={account?.mode === "litellm"
                    ? "Configure LiteLLM Admin MCP, request tags and static OAuth login registration for this deployment."
                    : "Configure LiteLLM Admin MCP and request tags for this deployment."} />
                <GatewayOptionsCard showLoginRegistration={account?.mode === "litellm"} />
                <A2AGatewayCard />
              </section>}
          <SpeechSettings revision={gatewaySaves} onSaved={onSpeechChange} />
        </>}
        {active === "harnesses" && <React.Suspense fallback={sectionLoading}>
          <HarnessSettings directory={directory && canDo("harnesses.manage")} onChanged={onCatalogChange}
            defaults={<>
              {canDo("defaults.manage") && <SessionDefaultsSettings harnesses={harnesses} models={models} modelsError={modelsError} onSave={onCatalogChange} />}
              {admin && <OrganizationInstructions />}
            </>} />
        </React.Suspense>}
        {active === "session-execution" && admin && <React.Suspense fallback={sectionLoading}><SessionExecutionSettings /></React.Suspense>}
        {active === "connections" && connections}
        {active === "security-privacy" && <>
          <PanelHeader title="Security & privacy" description="Manage your organization’s cloud access and privacy settings." />
          {canDo("cloud.manage") && <React.Suspense fallback={sectionLoading}><WorkloadIdentitySettings /></React.Suspense>}
          {admin && directory && <TelemetrySettings />}
          {admin && <McpCallbackSettings />}
          {admin && <PostHogSettings />}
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

function PersonalSecrets() {
  return <section className="settings-section">
    <PanelHeader as="h2" title="Session secrets" description="Your secrets are available only in turns you start, as MOYAI_SECRET_<NAME>. Saved values cannot be viewed." />
    <SecretList load={api.secretNames} change={api.changeSecret} />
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

/** The display name of a custom role; built-in names resolve without a request. */
function useRoleName(role?: string): string | undefined {
  const custom = Boolean(role && !isBuiltInRole(role))
  const { data } = useLoad(React.useCallback(() => custom ? loadRoles() : Promise.resolve(undefined), [custom]))
  return role === undefined ? undefined : roleLabel(role, data)
}

function ProfileSettings({ account, onAccountChange }: { account?: GatewayAccount; onAccountChange: AccountUpdate }) {
  const password = account?.signIn === "password"
  const roleName = useRoleName(account?.role)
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
        <AccountAvatar name={account?.name || ""} />
        <div><h2>{account?.name}</h2><p className="management-muted">{account?.email}</p></div>
      </div>
      {password && <Field label="Full name"><input value={name} onChange={event => setName(event.target.value)}
        required maxLength={160} /></Field>}
      <dl className="profile-details">
        <div><dt>Team</dt><dd>{account?.teamId
          ? <>{account.teamAlias ?? account.teamId}{account.teamAlias && <small className="settings-team-id">{account.teamId}</small>}</>
          : "No team"}</dd></div>
        <div><dt>Role</dt><dd>{roleName}</dd></div>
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

function AppearanceSettings() {
  const theme = React.useSyncExternalStore(subscribeAppearance, currentAppearance)
  const archiveAfter = React.useSyncExternalStore(subscribeArchiveAfter, archiveAfterDays, archiveAfterDays)
  return <section className="settings-section">
    <PanelHeader as="h2" title="Appearance" />
    <Field label="Theme">
      <Select aria-label="Theme" value={theme} onChange={event => setAppearance(event.currentTarget.value as Appearance)}>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </Select>
    </Field>
    <Field label="Auto-archive sessions after" hint="Quiet sessions and their children leave the list and board for the Archive.">
      <Select aria-label="Auto-archive sessions after" value={String(archiveAfter)}
        onChange={event => setArchiveAfterDays(Number(event.currentTarget.value) as ArchiveAfterDays)}>
        <option value="1">1 day</option>
        <option value="2">2 days</option>
        <option value="3">3 days</option>
        <option value="7">1 week</option>
        <option value="14">2 weeks</option>
        <option value="30">30 days</option>
        <option value="0">Never</option>
      </Select>
    </Field>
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
  const { data: roleList } = useLoad(loadRoles)
  const [search, setSearch] = React.useState("")
  const shown = team?.members.filter(member =>
    `${member.name} ${member.email} ${member.role} ${roleLabel(member.role, roleList)}`.toLowerCase().includes(search.trim().toLowerCase())) ?? []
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
          <td><span className={`settings-role settings-role-${member.role}`}>{roleLabel(member.role, roleList)}</span></td>
          <td><SignInLabel user={member} /></td>
          <td className="settings-muted-cell">{member.disabled ? "Disabled" : lastActive(member)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>
}

type RoleDialog =
  | { kind: "new"; initial?: { name: string; description: string; permissions: Permission[] } }
  | { kind: "edit"; role: RoleView }
  | { kind: "remove"; role: RoleView }

function RolesSettings({ canManage, canSeeUsers, held, onOpenUsersForRole, onPermissionsChanged }: {
  canManage: boolean
  canSeeUsers: boolean
  held: Permission[]
  onOpenUsersForRole: (roleId: string) => void
  onPermissionsChanged: () => Promise<void>
}) {
  const { data: roles, error, refresh } = useLoad(loadRoles)
  const [dialog, setDialog] = React.useState<RoleDialog | null>(null)
  const duplicateRole = (role: RoleView) => {
    const suffix = " copy"
    const name = `${role.name.slice(0, 60 - suffix.length).trimEnd()}${suffix}`
    setDialog({
      kind: "new",
      initial: {
        name,
        description: role.description,
        permissions: role.permissions.filter(id => !BASELINE_PERMISSIONS.includes(id) && held.includes(id)),
      },
    })
  }
  const handleSaved = () => {
    setDialog(null)
    void refresh()
    void onPermissionsChanged()
  }
  return <section className="settings-section">
    <PanelHeader as="h2" title="Roles & permissions" description="New SSO users join as members. Built-in roles stay fixed; custom roles grant any subset of admin permissions.">
      {canManage && <Button onClick={() => setDialog({ kind: "new" })}><Plus size={14} /> New role</Button>}
    </PanelHeader>
    {error && <ErrorNotice>{error}<Button variant="ghost" onClick={refresh}>Retry</Button></ErrorNotice>}
    {!roles && !error && <p role="status">Loading roles…</p>}
    {roles && <div className="settings-card settings-matrix-scroll">
      <table className="settings-table settings-permissions">
        <thead><tr>
          <th className="settings-matrix-sticky">Permission</th>
          {roles.map(role => <th key={role.id} className="settings-role-col">
            <div className="settings-role-col-inner">
              <span className="settings-role-head">
                <span className="settings-role-name">{role.name}</span>
                {canManage && <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild><Button variant="ghost" size="icon" aria-label={`Actions for ${role.name}`}><MoreHorizontal size={14} /></Button></DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="menu settings-menu" align="end" sideOffset={4}>
                      {!role.builtIn && <DropdownMenu.Item className="settings-menu-item" onSelect={() => setDialog({ kind: "edit", role })}>Edit role</DropdownMenu.Item>}
                      <DropdownMenu.Item className="settings-menu-item" onSelect={() => duplicateRole(role)}>Duplicate role</DropdownMenu.Item>
                      {!role.builtIn && <>
                        <DropdownMenu.Separator className="settings-menu-separator" />
                        <DropdownMenu.Item className="settings-menu-item settings-menu-danger" onSelect={() => setDialog({ kind: "remove", role })}>Remove role</DropdownMenu.Item>
                      </>}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>}
              </span>
              <span className="settings-role-meta">
                {canSeeUsers && role.memberCount > 0
                  ? <button type="button" className="settings-role-count-link" onClick={() => onOpenUsersForRole(role.id)}>
                      {role.memberCount} {role.memberCount === 1 ? "member" : "members"}
                    </button>
                  : <span>{role.memberCount} {role.memberCount === 1 ? "member" : "members"}</span>}
                {role.builtIn && <span className="settings-role-badge">Built-in</span>}
              </span>
              {role.description && <span className="settings-role-desc" title={role.description}>{role.description}</span>}
            </div>
          </th>)}
        </tr></thead>
        <tbody>
          {PERMISSION_GROUPS.map(group => {
            const items = PERMISSIONS.filter(definition => definition.group === group.id)
            return <React.Fragment key={group.id}>
              <tr className="settings-matrix-group-row">
                <th scope="colgroup" colSpan={roles.length + 1} className="settings-matrix-group-cell">
                  <span>{group.label}</span>
                  <small>{group.description}</small>
                </th>
              </tr>
              {items.map(definition => <tr key={definition.id}>
                <td className="settings-matrix-sticky">{definition.label}</td>
                {roles.map(role => <td key={role.id}>{role.permissions.includes(definition.id)
                  ? <Check size={15} aria-label="Allowed" className="settings-allowed" />
                  : <Minus size={15} aria-label="Not allowed" className="settings-denied" />}</td>)}
              </tr>)}
            </React.Fragment>
          })}
        </tbody>
      </table>
    </div>}
    {dialog?.kind === "new" && <RoleEditor initial={dialog.initial} held={held} onClose={() => setDialog(null)} onSaved={handleSaved} />}
    {dialog?.kind === "edit" && <RoleEditor role={dialog.role} held={held} onClose={() => setDialog(null)} onSaved={handleSaved} />}
    {dialog?.kind === "remove" && <RemoveRole role={dialog.role} canSeeUsers={canSeeUsers}
      onViewMembers={() => { const id = dialog.role.id; setDialog(null); onOpenUsersForRole(id) }}
      onClose={() => setDialog(null)} onRemoved={handleSaved} />}
  </section>
}

function RoleEditor({ role, initial, held, onClose, onSaved }: {
  role?: RoleView
  initial?: { name: string; description: string; permissions: Permission[] }
  held: Permission[]
  onClose: () => void
  onSaved: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [name, setName] = React.useState(role?.name ?? initial?.name ?? "")
  const [description, setDescription] = React.useState(role?.description ?? initial?.description ?? "")
  const [granted, setGranted] = React.useState<Permission[]>(
    role?.permissions.filter(id => !BASELINE_PERMISSIONS.includes(id)) ?? initial?.permissions ?? [],
  )
  const starters = React.useMemo(
    () => ROLE_STARTERS.filter(starter => starter.permissions.every(permission => held.includes(permission))),
    [held],
  )
  const grantableGroups = React.useMemo(
    () => PERMISSION_GROUPS.filter(group => group.id !== "baseline"),
    [],
  )
  const toggleGroup = (groupId: string) => {
    const groupGrantable = PERMISSIONS
      .filter(definition => definition.group === groupId && !definition.baseline && held.includes(definition.id))
      .map(definition => definition.id)
    if (!groupGrantable.length) return
    const allSelected = groupGrantable.every(id => granted.includes(id))
    setGranted(current => allSelected
      ? current.filter(id => !groupGrantable.includes(id))
      : [...new Set([...current, ...groupGrantable])])
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const body = { name: name.trim(), description: description.trim(), permissions: granted }
    setBusy(true); setError("")
    try {
      await (role ? api.updateRole(role.id, body) : api.createRole(body))
      onSaved()
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <ManagementDialog wide open onOpenChange={open => { if (!open && !busy) onClose() }}
    title={role ? `Edit ${role.name}` : initial ? "Duplicate role" : "New role"}
    description="Everyone with this role keeps the 4 member baseline permissions plus the admin permissions you pick below."
    footer={<>
      <span className="settings-role-grant-summary">{granted.length} of {GRANTABLE_PERMISSIONS.length} admin permissions selected</span>
      <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="submit" form="role-editor" disabled={busy}>{busy ? "Saving…" : role ? "Save changes" : "Create role"}</Button>
    </>}>
    <form id="role-editor" className="management-form" onSubmit={submit}>
      {!role && !initial && starters.length > 0 && <div className="settings-role-starters">
        <span className="settings-role-starters-label">Start from a preset</span>
        <div className="settings-role-starter-list">
          {starters.map(starter => <button key={starter.name} type="button"
            className={`settings-role-starter${name.trim() === starter.name ? " active" : ""}`}
            disabled={busy} onClick={() => { setName(starter.name); setDescription(starter.description); setGranted(starter.permissions) }}>
            <strong>{starter.name}</strong>
            <small>{starter.permissions.length} permissions</small>
          </button>)}
        </div>
      </div>}
      <div className="settings-form-grid">
        <Field label="Name"><input name="name" value={name} onChange={event => setName(event.target.value)} required maxLength={60} autoFocus placeholder="e.g. Support engineer" /></Field>
        <Field label="Description" hint="Optional. Shown under the role name in the matrix.">
          <input name="description" value={description} onChange={event => setDescription(event.target.value)} maxLength={200} placeholder="e.g. Reviews flagged feedback and workspace usage" />
        </Field>
      </div>
      <div className="settings-permission-groups">
        {grantableGroups.map(group => {
          const items = PERMISSIONS.filter(definition => definition.group === group.id)
          const grantableInGroup = items.filter(definition => held.includes(definition.id))
          const allSelected = grantableInGroup.length > 0 && grantableInGroup.every(definition => granted.includes(definition.id))
          return <fieldset key={group.id} className="settings-permission-group">
            <div className="settings-permission-group-head">
              <div>
                <legend>{group.label}</legend>
                <small>{group.description}</small>
              </div>
              {grantableInGroup.length > 0 && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => toggleGroup(group.id)}>
                {allSelected ? "Clear" : "Select all"}
              </Button>}
            </div>
            <div className="settings-permission-picker">
              {items.map(definition => {
                const grantable = held.includes(definition.id)
                return <label key={definition.id} className={`management-check${grantable ? "" : " settings-permission-locked"}`}
                  title={grantable ? undefined : "You can only grant permissions you hold yourself."}>
                  <input type="checkbox" checked={granted.includes(definition.id)} disabled={busy || !grantable}
                    onChange={event => setGranted(current => event.target.checked
                      ? [...current, definition.id]
                      : current.filter(id => id !== definition.id))} />
                  <span>{definition.label}{!grantable && <small className="settings-permission-lock-note"> (not in your role)</small>}</span>
                </label>
              })}
            </div>
          </fieldset>
        })}
      </div>
      <p className="settings-baseline-note">Always included: Start sessions and chat with bots, use team LiteLLM models and MCP tools, create bots and automations, and view team members.</p>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

function RemoveRole({ role, canSeeUsers, onViewMembers, onClose, onRemoved }: {
  role: RoleView; canSeeUsers: boolean; onViewMembers: () => void; onClose: () => void; onRemoved: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  async function remove() {
    setBusy(true); setError("")
    try { await api.deleteRole(role.id); onRemoved() } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }} title={`Remove ${role.name}?`}
    description={role.memberCount
      ? `${role.memberCount} ${role.memberCount === 1 ? "person holds" : "people hold"} this role. Reassign them to another role before removing it.`
      : "Nobody holds this role. Removing it cannot be undone."}
    footer={<>
      <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      {role.memberCount > 0 && canSeeUsers && <Button variant="outline" disabled={busy} onClick={onViewMembers}>View assigned users</Button>}
      <Button variant="destructive" disabled={busy || role.memberCount > 0} onClick={() => void remove()}>{busy ? "Removing…" : "Remove role"}</Button>
    </>}>
    {error && <ErrorNotice>{error}</ErrorNotice>}
  </ManagementDialog>
}

type UserDialog = { kind: "add" } | { kind: "edit"; user: MoyaiUser } | { kind: "remove"; user: MoyaiUser }

function UsersSettings({ currentUserId, passwordAccounts, canManageUsers, canManageRoles, isAdmin, held, roleFilter, onRoleFilterChange, onPermissionsChanged }: {
  currentUserId?: string; passwordAccounts: boolean; canManageUsers: boolean; canManageRoles: boolean; isAdmin: boolean
  held: Permission[]; roleFilter: string; onRoleFilterChange: (roleId: string) => void; onPermissionsChanged: () => Promise<void>
}) {
  const { data, setData, error, refresh } = useLoad(api.listUsers)
  const { data: roleList } = useLoad(loadRoles)
  const roleOptions = (roleList ?? [])
    .filter(role => canAuthorizeRole(role.id, roleList, held, isAdmin))
    .map(role => ({ value: role.id as UserRole, label: role.name }))
  const roleFilterOptions = [
    { value: "", label: "All roles" },
    ...(roleList ?? []).map(role => ({ value: role.id, label: role.name })),
  ]
  const [search, setSearch] = React.useState("")
  const [dialog, setDialog] = React.useState<UserDialog | null>(null)
  const [actionError, setActionError] = React.useState("")
  const users = data?.users ?? []
  const teamAliases = data?.teamAliases ?? {}
  const query = search.trim().toLowerCase()
  const shown = users.filter(user =>
    (!roleFilter || user.role === roleFilter)
    && userSearchText(user, teamAliases).includes(query),
  )
  const teams = [...new Set(users.map(user => user.teamId).filter((team): team is string => Boolean(team)))].sort()

  async function change(user: MoyaiUser, update: Parameters<typeof api.updateUser>[1]) {
    setActionError("")
    try {
      const { user: next } = await api.updateUser(user.id, update)
      setData(current => current && { ...current, users: current.users.map(row => row.id === next.id ? next : row) })
      if (user.id === currentUserId && update.role !== undefined) void onPermissionsChanged()
    } catch (err) { setActionError(errorMessage(err)) }
  }

  return <section className="settings-section">
    <PanelHeader as="h2" title="Users" description="SSO adds people to their LiteLLM team automatically.">
      {passwordAccounts && canManageUsers && <Button onClick={() => setDialog({ kind: "add" })}><Plus size={14} /> Add user</Button>}
    </PanelHeader>
    {(error || actionError) && <ErrorNotice>{error || actionError}</ErrorNotice>}
    <div className="management-toolbar">
      <SearchField value={search} onChange={setSearch} placeholder="Search by name, email, or team" />
      {roleList && roleList.length > 0 && <SearchSelect<string> compact label="Filter by role" value={roleFilter}
        options={roleFilterOptions} onChange={onRoleFilterChange} />}
      <span className="management-count">{shown.length} {shown.length === 1 ? "user" : "users"}</span>
    </div>
    {data && (shown.length ? <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Name</th><th>Team</th><th>Role</th><th>Sign-in</th><th>Last active</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{shown.map(user => {
          const manageable = canAuthorizeRole(user.role, roleList, held, isAdmin)
          return <tr key={user.id} className={user.disabled ? "settings-disabled" : undefined}>
          <td><Person user={user} you={user.id === currentUserId} /></td>
          <td>{user.teamId
            ? <span className="settings-team">{teamLabel(user.teamId, teamAliases)}
                {teamAliasFor(user.teamId, teamAliases) && <small className="settings-team-id">{user.teamId}</small>}</span>
            : <span className="settings-muted-cell">None</span>}</td>
          <td>
            {canManageRoles && manageable
              ? <SearchSelect<UserRole> compact label={`Role for ${user.name}`} value={user.role}
                  options={roleOptions} onChange={role => void change(user, { role })} />
              : <span className={`settings-role settings-role-${user.role}`}>{roleLabel(user.role, roleList)}</span>}
          </td>
          <td><SignInLabel user={user} /></td>
          <td className="settings-muted-cell">{user.disabled ? <span className="settings-tag settings-tag-danger">Disabled</span> : lastActive(user)}</td>
          <td className="settings-actions-cell">
            {canManageUsers && manageable && <DropdownMenu.Root>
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
            </DropdownMenu.Root>}
          </td>
        </tr>
        })}</tbody>
      </table>
    </div> : <EmptyState icon={UsersRound} title="No matching users" description={roleFilter ? "Nobody currently holds this role. Clear the role filter or try another search." : "Try another name, email, or team."} />)}
    <datalist id="settings-teams">{teams.map(team => <option key={team} value={team} label={teamAliasFor(team, teamAliases)} />)}</datalist>
    {dialog?.kind === "add" && <UserEditor passwordAccounts={passwordAccounts} roleOptions={roleOptions} canEditRole={canManageRoles}
      onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void refresh() }} />}
    {dialog?.kind === "edit" && <UserEditor user={dialog.user} teamAlias={teamAliasFor(dialog.user.teamId, teamAliases)} passwordAccounts={passwordAccounts}
      roleOptions={roleOptions} canEditRole={canManageRoles && canAuthorizeRole(dialog.user.role, roleList, held, isAdmin)}
      onClose={() => setDialog(null)} onSaved={() => {
        const editedSelf = dialog.user.id === currentUserId
        setDialog(null)
        void refresh()
        if (editedSelf) void onPermissionsChanged()
      }} />}
    {dialog?.kind === "remove" && <RemoveUser user={dialog.user} onClose={() => setDialog(null)} onRemoved={() => { setDialog(null); void refresh() }} />}
  </section>
}

function UserEditor({ user, teamAlias, passwordAccounts, roleOptions, canEditRole, onClose, onSaved }: {
  user?: MoyaiUser; teamAlias?: string; passwordAccounts: boolean
  roleOptions: Array<{ value: UserRole; label: string }>; canEditRole: boolean
  onClose: () => void; onSaved: () => void
}) {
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
          ...(canEditRole && role !== user.role ? { role } : {}),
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
      {canEditRole && <Field label="Role">
        <SearchSelect<UserRole> label="Role" options={roleOptions} value={role} onChange={setRole} />
      </Field>}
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
      description="Once a day, Moyai sends LiteLLM an anonymous count of how much this deployment uses the AI gateway, MCP gateway and skills, and how often each page is opened. It never says who opened a page. It never sends prompts, code, names, emails, repositories, MCP server names or skill names. Nothing is sent during the first 24 hours after install." />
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

  const chosenHarness = (draft.harnessId === undefined ? data?.harnessId : draft.harnessId) || data?.fallback.harnessId || ""
  const chosenModel = (draft.modelId === undefined ? data?.modelId : draft.modelId) ?? ""
  const offered = modelsForHarness(models, chosenHarness)
  const modelOptions = offered.map(({ id, isAutoRouter }) => ({ value: id, label: isAutoRouter ? `${modelLabel(id)} (auto router)` : modelLabel(id), icon: <ModelLogo modelId={id} /> }))
  if (chosenModel && !offered.some(model => model.id === chosenModel)) {
    modelOptions.push({ value: chosenModel, label: modelLabel(chosenModel) + " (unavailable)", icon: <ModelLogo modelId={chosenModel} /> })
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
              disabled={busy} onChange={harnessId => edit({ harnessId,
                ...(chosenModel ? { modelId: modelAfterHarnessChange(models, harnessId || data.fallback.harnessId, chosenModel) } : {}),
              })}
              options={[{ value: "", label: "Automatic (based on model)" },
                ...harnesses.map(harness => ({ value: harness.id, label: harness.name, icon: <HarnessLogo harnessId={harness.id} size={15} /> }))]} />
          </Field>
          <Field label="Default model">
            <SearchSelect label="Default model" value={(draft.modelId === undefined ? data.modelId : draft.modelId) ?? ""}
              disabled={busy} onChange={modelId => edit({ modelId })}
              options={[{ value: "", label: "Deployment default (" + modelLabel(modelAfterHarnessChange(models, chosenHarness, data.fallback.modelId)) + ")" }, ...modelOptions]} />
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

function GatewaySettings({ onSave, signedInWithSso, onModelsChange }: {
  onSave: (settings: GatewaySettingsView) => void
  signedInWithSso: boolean
  onModelsChange: () => Promise<void>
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
    {settings?.url && <React.Suspense fallback={sectionLoading}>
      <GatewayModelsCard key={"models:" + (settings.updatedAt ?? "new")} onChanged={onModelsChange} />
    </React.Suspense>}
    <GatewayOptionsCard showLoginRegistration={false} />
    <A2AGatewayCard />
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
