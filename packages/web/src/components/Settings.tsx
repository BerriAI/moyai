import React from "react"
import { DropdownMenu } from "radix-ui"
import { BarChart3, Blocks, Check, Cloud, Download, Github, Slack, KeyRound, MessageSquareWarning, Minus, MoreHorizontal, Plus, Server, ShieldCheck, SlidersHorizontal, Tag, UserRound, Users, UsersRound, type LucideIcon } from "lucide-react"
import { BASELINE_PERMISSIONS, GRANTABLE_PERMISSIONS, PERMISSIONS, PERMISSION_GROUPS, isBuiltInRole, type FeedbackStatus, type GatewayAuthMethod, type GatewaySettingsInput, type GatewaySettingsView, type HarnessEntry, type MoyaiUser, type Permission, type RoleView, type SsoSettingsView, type TeamSummary, type TeamView, type UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem, type SessionDefaultsView } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { Initials } from "../brand"
import { SidebarPane } from "./Sidebar"
import { HarnessLogo } from "./HarnessLogo"
import { SearchSelect } from "./SearchSelect"
import { GitHubAccess } from "./GitHubAccess"
import { WorkloadIdentitySettings } from "./WorkloadIdentitySettings"
import { SlackAccess } from "./SlackAccount"
import { teamAliasFor, teamLabel, userSearchText } from "../teamDisplay"
import { saveAndRefreshCatalog } from "../catalogRefresh"
import { personalSecretNamesLoader, savePersonalSecret } from "../personalSecrets"
import { resolveSettingsSection, type SettingsSection } from "../appRoute"
import "./settings.css"

const WorkspaceIntegrations = React.lazy(() => import("./WorkspaceIntegrations"))
const UsageAnalyticsPanel = React.lazy(() => import("./UsageAnalyticsPanel"))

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
  { name: "Support engineer", description: "Reviews flagged feedback and workspace usage.", permissions: ["usage.view-all", "feedback.review"] },
  { name: "IT administrator", description: "Manages users, teams, SSO, Slack, and GitHub.", permissions: ["users.manage", "teams.manage", "sso.manage", "slack.manage", "github.manage"] },
  { name: "Platform operator", description: "Configures harnesses, defaults, gateway, and cloud access.", permissions: ["harnesses.manage", "defaults.manage", "gateway.manage", "cloud.manage"] },
]

function canAuthorizeRole(roleId: string, roles: RoleView[] | undefined, held: readonly Permission[], isAdmin: boolean): boolean {
  if (roleId === "admin") return isAdmin
  const role = roles?.find(entry => entry.id === roleId)
  if (!role) return isAdmin || roleId === "member"
  return role.permissions.every(permission => held.includes(permission))
}

export default function Settings({ account, onAccountChange, section, onSelectSection, onReplaceSection, collapsed, onCollapse, githubReturn, onGitHubReturnHandled, slackError, onSlackReturnHandled, onGatewayChange, harnesses, models, modelsError, onCatalogChange, onOpenSession }: {
  account?: GatewayAccount
  onAccountChange: AccountUpdate
  onGatewayChange: (settings: GatewaySettingsView) => void
  harnesses: HarnessEntry[]
  models: ModelItem[]
  modelsError: string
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
  const held = account?.permissions ?? (admin ? PERMISSIONS.map(({ id }) => id) : [...BASELINE_PERMISSIONS])
  const canDo = (permission: Permission) => held.includes(permission)
  // Mirrors the server's usesDirectory: only these modes serve the directory APIs (users, teams, roles).
  const directory = account !== undefined && ["accounts", "litellm", "proxy"].includes(account.mode)
  const passwordAccounts = account?.mode === "accounts" || account?.mode === "litellm"
  // Role managers reach the Users page to assign roles; every other user action needs users.manage.
  const canSeeUsers = canDo("users.manage") || canDo("roles.manage")
  const everyOrganizationItem: Array<[SettingsSection, string, LucideIcon, Permission]> = [
    ...(directory ? [["teams", "Teams", Tag, "teams.manage"] as [SettingsSection, string, LucideIcon, Permission]] : []),
    ["usage", "Usage", BarChart3, "usage.view-all"],
    ...(account?.mode === "accounts" ? [["sso", "Single sign-on", KeyRound, "sso.manage"] as [SettingsSection, string, LucideIcon, Permission]] : []),
    ...(account?.mode === "accounts" ? [["gateway", "AI Gateway", Server, "gateway.manage"] as [SettingsSection, string, LucideIcon, Permission]] : []),
    ...(directory ? [["harnesses", "Harnesses", Blocks, "harnesses.manage"] as [SettingsSection, string, LucideIcon, Permission]] : []),
    ...(directory ? [["session-defaults", "Session defaults", SlidersHorizontal, "defaults.manage"] as [SettingsSection, string, LucideIcon, Permission]] : []),
    ["feedback", "Feedback", MessageSquareWarning, "feedback.review"],
    ["slack", "Slack", Slack, "slack.manage"],
    ["github", "GitHub", Github, "github.manage"],
    ["cloud-access", "Cloud access", Cloud, "cloud.manage"],
  ]
  const organization: Array<[SettingsSection, string, LucideIcon]> = [
    ...(directory && canSeeUsers ? [["members", "Users", UsersRound] as [SettingsSection, string, LucideIcon]] : []),
    ...everyOrganizationItem
      .filter(([, , , permission]) => canDo(permission))
      .map(([id, label, Icon]) => [id, label, Icon] as [SettingsSection, string, LucideIcon]),
  ]
  const groups: Array<{ label: string; items: Array<[SettingsSection, string, LucideIcon]> }> = [
    { label: "Account", items: [
      ["profile", "Profile", UserRound], ["secrets", "Secrets", KeyRound],
      ...(canDo("usage.view-all") ? [] : [["usage", "Usage", BarChart3] as [SettingsSection, string, LucideIcon]]),
      ...(canDo("slack.manage") ? [] : [["slack", "Slack", Slack] as [SettingsSection, string, LucideIcon]]),
      ...(canDo("github.manage") ? [] : [["github", "GitHub", Github] as [SettingsSection, string, LucideIcon]]),
    ] },
    ...(directory ? [{ label: "Team", items: [["team", "Team members", Users], ["roles", "Roles & permissions", ShieldCheck]] as Array<[SettingsSection, string, LucideIcon]> }] : []),
    ...(organization.length ? [{ label: "Organization", items: organization }] : []),
  ]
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
    onSelectSection("members")
  }, [onSelectSection])
  const visible = groups.flatMap(group => group.items.map(([id]) => id))
  const active = resolveSettingsSection(section, visible)
  React.useLayoutEffect(() => {
    if (active !== section) onReplaceSection(active)
  }, [active, onReplaceSection, section])
  return <div className="settings-layout">
    <SidebarPane title="Settings" className={collapsed ? "settings-nav collapsed" : "settings-nav"} onCollapse={onCollapse}>
      {groups.map(group => <div key={group.label} className="settings-nav-group" role="group" aria-label={group.label}>
        {groups.length > 1 && <h3>{group.label}</h3>}
        {group.items.map(([id, label, Icon]) => <button key={id} className="sidebar-link" type="button" aria-current={active === id ? "page" : undefined} onClick={() => {
          if (id === "members") setUsersRoleFilter("")
          onSelectSection(id)
        }}>
          <Icon size={16} />{label}
        </button>)}
      </div>)}
    </SidebarPane>
    <div className="management-panel" key={active}>
      <div className={active === "usage" || active === "roles" ? "panel-content settings-content settings-content-wide" : "panel-content settings-content"}>
        {active === "profile" && <ProfileSettings account={account} onAccountChange={onAccountChange} />}
        {active === "secrets" && <PersonalSecrets />}
        {active === "usage" && (
          <React.Suspense fallback={<p role="status">Loading usage analytics…</p>}>
            <UsageAnalyticsPanel onOpenSession={onOpenSession} />
          </React.Suspense>
        )}
        {active === "team" && <TeamSettings />}
        {active === "roles" && <RolesSettings canManage={canDo("roles.manage")} canSeeUsers={canSeeUsers} held={held}
          onOpenUsersForRole={openUsersForRole} onPermissionsChanged={refreshSignedInAccount} />}
        {active === "members" && canSeeUsers && <UsersSettings currentUserId={account?.directoryId ?? account?.subject ?? account?.id}
          passwordAccounts={passwordAccounts} canManageUsers={canDo("users.manage")} canManageRoles={canDo("roles.manage")}
          isAdmin={admin} held={held} roleFilter={usersRoleFilter} onRoleFilterChange={setUsersRoleFilter}
          onPermissionsChanged={refreshSignedInAccount} />}
        {active === "teams" && canDo("teams.manage") && <TeamsSettings onAliasSaved={({ id, alias }) => {
          if (id === account?.teamId) onAccountChange({ teamAlias: alias })
        }} />}
        {active === "sso" && canDo("sso.manage") && <SsoSettings />}
        {active === "gateway" && canDo("gateway.manage") && account?.mode === "accounts" &&
          <GatewaySettings onSave={onGatewayChange} signedInWithSso={account.signIn === "sso"} />}
        {active === "harnesses" && canDo("harnesses.manage") && <HarnessSettings onChanged={onCatalogChange} />}
        {active === "session-defaults" && canDo("defaults.manage") && <SessionDefaultsSettings harnesses={harnesses} models={models}
          modelsError={modelsError} onSave={onCatalogChange} />}
        {active === "feedback" && canDo("feedback.review") && <FeedbackSettings />}
        {active === "slack" && (canDo("slack.manage")
          ? <React.Suspense fallback={<p role="status">Loading Slack settings…</p>}>
              <WorkspaceIntegrations allowToolChoice={account?.gatewaySignIn} returnError={slackError} onReturnHandled={onSlackReturnHandled} />
            </React.Suspense>
          : <section className="settings-section">
              <PanelHeader title="Slack" />
              <SlackAccess allowToolChoice={account?.gatewaySignIn} />
            </section>)}
        {active === "cloud-access" && canDo("cloud.manage") && <WorkloadIdentitySettings />}
        {active === "github" && <section className="settings-section">
          <PanelHeader title="GitHub" />
          <GitHubAccess admin={canDo("github.manage")} result={githubReturn.result} returnError={githubReturn.error} onReturnHandled={onGitHubReturnHandled} />
        </section>}
      </div>
    </div>
  </div>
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

function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = React.useState<T>()
  const [error, setError] = React.useState("")
  const refresh = React.useCallback(async () => {
    try { setData(await load()); setError("") } catch (err) { setError(errorMessage(err)) }
  }, [load])
  React.useEffect(() => { void refresh() }, [refresh])
  return { data, setData, error, refresh }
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
        <Initials name={account?.name || ""} />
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
    <PanelHeader title="Roles & permissions" description="New SSO users join as members. Built-in roles stay fixed; custom roles grant any subset of admin permissions.">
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
    <PanelHeader title="Users" description="SSO adds people to their LiteLLM team automatically.">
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

function HarnessSettings({ onChanged }: { onChanged: () => Promise<void> }) {
  const { data, setData, error } = useLoad(api.harnessSettings)
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [saved, setSaved] = React.useState(false)
  const rows = data?.harnesses ?? []
  const enabledCount = rows.filter(harness => !harness.disabled).length

  async function toggle(id: string, disabled: boolean) {
    const next = rows.map(harness => harness.id === id ? { ...harness, disabled } : harness)
    setBusy(true); setSaveError(""); setSaved(false)
    try {
      await saveAndRefreshCatalog(
        () => api.saveHarnessSettings(next.filter(harness => harness.disabled).map(harness => harness.id)),
        setData, onChanged,
      )
      setSaved(true)
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <section className="settings-section">
    <PanelHeader title="Harnesses"
      description="Choose which coding agents people can use. A disabled agent disappears from pickers, and new sessions, switches, and turns on it are rejected. At least one agent stays enabled." />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {!data && !error && <p role="status">Loading harnesses…</p>}
    {data && <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Agent</th><th>Status</th></tr></thead>
        <tbody>{rows.map(harness => {
          const lastEnabled = !harness.disabled && enabledCount === 1
          return <tr key={harness.id} className={harness.disabled ? "settings-disabled" : undefined}>
            <td><div className="settings-person"><HarnessLogo harnessId={harness.id} label={`${harness.name} logo`} size={18} />
              <span><strong>{harness.name}</strong><small>{harness.description}</small></span></div></td>
            <td>
              <label className="management-check" title={lastEnabled ? "At least one agent must stay enabled." : undefined}>
                <input type="checkbox" checked={!harness.disabled} disabled={busy || lastEnabled}
                  aria-label={`Enable ${harness.name}`} onChange={event => void toggle(harness.id, !event.target.checked)} />
                {harness.disabled ? "Disabled" : "Enabled"}
              </label>
            </td>
          </tr>
        })}</tbody>
      </table>
    </div>}
    <span role="status" className="management-muted">{saved ? "Harness settings saved. Existing sessions on a disabled agent can no longer run turns." : ""}</span>
  </section>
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

  return <section className="settings-section">
    <PanelHeader title="Session defaults" />
    {(error || saveError) && <ErrorNotice>{error || saveError}</ErrorNotice>}
    {data && <form className="settings-card" onSubmit={event => { event.preventDefault(); void save(draft) }}>
      <div className="settings-card-body">
        <p className="management-muted">Choose the default harness and model for new sessions. Each person’s last model pick starts their own new web and Slack sessions while the AI Gateway still offers it.</p>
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
  </section>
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
          <select className="management-input" value={method} onChange={event => setMethod(event.target.value === "token-exchange" ? "token-exchange" : "service-account")}>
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
      {method === "token-exchange" && <p className="management-muted">
        Commit sends each user's identity provider token directly to LiteLLM. Configure Single sign-on first, save the gateway settings,
        then sign in with SSO to test. Password accounts cannot use this method.
      </p>}
    </div>
    <footer className="settings-card-footer">
      <span role="status" className="management-muted">{status || (saved ? "Gateway settings saved." : "")}</span>
      <Button type="submit" disabled={busy}>Save changes</Button>
      <Button type="button" variant="outline" onClick={testSavedConnection}
        disabled={busy || !settings.url || (settings.method === "token-exchange" && !signedInWithSso)}>Test saved connection</Button>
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
