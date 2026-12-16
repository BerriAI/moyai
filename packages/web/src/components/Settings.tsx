import React from "react"
import { DropdownMenu } from "radix-ui"
import { Check, Github, Hash, KeyRound, Minus, MoreHorizontal, Plus, ShieldCheck, UserRound, Users, UsersRound, type LucideIcon } from "lucide-react"
import type { MoyaiUser, SsoSettingsView, TeamView, UserRole } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { CopyValue } from "./IntegrationsPanel"
import { GitHubAccess } from "./GitHubAccess"
import "./settings.css"

const WorkspaceIntegrations = React.lazy(() => import("./WorkspaceIntegrations"))

export type SettingsSection = "profile" | "team" | "roles" | "members" | "sso" | "slack" | "github"

const ROLE_LABEL: Record<UserRole, string> = { admin: "Admin", member: "Member" }

export default function Settings({ account, onAccountChange, section, onSelectSection, githubReturn, onGitHubReturnHandled }: {
  account?: GatewayAccount
  onAccountChange: AccountUpdate
  section: SettingsSection
  onSelectSection: (section: SettingsSection) => void
  githubReturn: { result: string | null; error: string | null }
  onGitHubReturnHandled: () => void
}) {
  const admin = account?.role === "admin"
  const directory = account?.mode !== "dev"
  const passwordAccounts = account?.mode === "accounts" || account?.mode === "litellm"
  const organization: Array<[SettingsSection, string, LucideIcon]> = [
    ...(directory ? [["members", "Users", UsersRound] as [SettingsSection, string, LucideIcon]] : []),
    ...(account?.mode === "accounts" ? [["sso", "Single sign-on", KeyRound] as [SettingsSection, string, LucideIcon]] : []),
    ["slack", "Slack", Hash],
    ["github", "GitHub", Github],
  ]
  const groups: Array<{ label: string; items: Array<[SettingsSection, string, LucideIcon]> }> = [
    { label: "Account", items: admin ? [["profile", "Profile", UserRound]] : [["profile", "Profile", UserRound], ["github", "GitHub", Github]] },
    ...(directory ? [{ label: "Team", items: [["team", "Members", Users], ["roles", "Roles & permissions", ShieldCheck]] as Array<[SettingsSection, string, LucideIcon]> }] : []),
    ...(admin ? [{ label: "Organization", items: organization }] : []),
  ]
  const visible = groups.flatMap(group => group.items.map(([id]) => id))
  const active = visible.includes(section) ? section : "profile"
  return <div className="management-panel settings-panel">
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="Settings">
        <h1>Settings</h1>
        {groups.map(group => <div key={group.label} className="settings-nav-group">
          <span>{group.label}</span>
          {group.items.map(([id, label, Icon]) => <button key={id} type="button" aria-current={active === id ? "page" : undefined} onClick={() => onSelectSection(id)}>
            <Icon size={15} />{label}
          </button>)}
        </div>)}
      </nav>
      <div className="settings-content">
        {active === "profile" && <ProfileSettings account={account} onAccountChange={onAccountChange} />}
        {active === "team" && <TeamSettings />}
        {active === "roles" && <RolesSettings />}
        {active === "members" && admin && <UsersSettings currentUserId={account?.subject ?? account?.id} passwordAccounts={passwordAccounts} />}
        {active === "sso" && admin && <SsoSettings />}
        {active === "slack" && admin && <React.Suspense fallback={<p role="status">Loading Slack settings…</p>}><WorkspaceIntegrations /></React.Suspense>}
        {active === "github" && <section className="settings-section">
          <PanelHeader title="GitHub" description={admin ? "Connect your existing GitHub App and manage repository access." : "Link your GitHub account and view the repositories your agents can access."} />
          <GitHubAccess admin={admin} result={githubReturn.result} returnError={githubReturn.error} onReturnHandled={onGitHubReturnHandled} />
        </section>}
      </div>
    </div>
  </div>
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase()).join("") || "?"
}

function Person({ user, you }: { user: Pick<MoyaiUser, "name" | "email">; you?: boolean }) {
  return <div className="settings-person">
    <span className="settings-avatar" aria-hidden="true">{initials(user.name)}</span>
    <span><strong>{user.name}{you && <em> (you)</em>}</strong><small>{user.email}</small></span>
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
    <PanelHeader title="Profile" description={password ? "Your name and sign-in details for Moyai." : "Your identity provider manages your name, email, and team."} />
    <form className="settings-card" onSubmit={save}>
      <div className="settings-card-body settings-form-grid">
        <Field label="Full name"><input className="management-input" value={name} onChange={event => setName(event.target.value)} disabled={!password} required maxLength={160} /></Field>
        <Field label="Email"><input className="management-input" value={account?.email ?? ""} disabled /></Field>
        <Field label="Team" hint="The LiteLLM team your models and tools come from."><input className="management-input" value={account?.teamId ?? "No team"} disabled /></Field>
        <Field label="Role"><input className="management-input" value={account ? ROLE_LABEL[account.role] : ""} disabled /></Field>
      </div>
      {password && <footer className="settings-card-footer">
        <span role="status" className="management-muted">{saved}</span>
        {error && <ErrorNotice>{error}</ErrorNotice>}
        <Button type="submit" disabled={busy || !name.trim() || name === account?.name}>{busy ? "Saving…" : "Save"}</Button>
      </footer>}
    </form>
    <div className="settings-card settings-row-card">
      <div><h2>Sign-in method</h2><p>{password ? "You sign in with your email and a password." : "You sign in with single sign-on."}</p></div>
      {password && <Button variant="outline" onClick={() => setPasswordOpen(true)}>Change password</Button>}
    </div>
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
  const { data: team, error } = useLoad<TeamView>(api.team)
  return <section className="settings-section">
    <PanelHeader eyebrow="LiteLLM team" title={team?.id ?? "Team"}
      description="People who share your LiteLLM team, its models, and its tools." />
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {team && !team.id && <EmptyState icon={Users} title="You’re not on a team yet"
      description="Your team comes from your identity provider’s group claim. For password accounts, an admin sets it under Users." />}
    {team?.id && <div className="settings-card">
      <table className="settings-table">
        <thead><tr><th>Name</th><th>Role</th><th>Sign-in</th><th>Last active</th></tr></thead>
        <tbody>{team.members.map(member => <tr key={member.id}>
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
    <PanelHeader title="Roles & permissions" description="Each person has one role. People who sign in with SSO for the first time join as members, or as admin when Moyai has none yet. Admins can change anyone’s role." />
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
  const query = search.trim().toLowerCase()
  const shown = users.filter(user => `${user.name} ${user.email} ${user.teamId ?? ""}`.toLowerCase().includes(query))
  const teams = [...new Set(users.map(user => user.teamId).filter((team): team is string => Boolean(team)))].sort()

  async function change(user: MoyaiUser, update: Parameters<typeof api.updateUser>[1]) {
    setActionError("")
    try {
      const { user: next } = await api.updateUser(user.id, update)
      setData({ users: users.map(row => row.id === next.id ? next : row) })
    } catch (err) { setActionError(errorMessage(err)) }
  }

  return <section className="settings-section">
    <PanelHeader title="Users" description="Everyone who can sign in to Moyai. People who sign in with SSO are added automatically to their LiteLLM team.">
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
          <td className="settings-mono-cell">{user.teamId ?? <span className="settings-muted-cell">None</span>}</td>
          <td>
            <select className="settings-role-select" aria-label={`Role for ${user.name}`} value={user.role}
              onChange={event => void change(user, { role: event.target.value as UserRole })}>
              <option value="admin">Admin</option>
              <option value="member">Member</option>
            </select>
          </td>
          <td><SignInLabel user={user} /></td>
          <td className="settings-muted-cell">{user.disabled ? <span className="settings-tag settings-tag-danger">Disabled</span> : lastActive(user)}</td>
          <td className="settings-actions-cell">
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild><Button variant="ghost" size="icon" aria-label={`Actions for ${user.name}`}><MoreHorizontal size={16} /></Button></DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="settings-menu" align="end" sideOffset={4}>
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
    <datalist id="settings-teams">{teams.map(team => <option key={team} value={team} />)}</datalist>
    {dialog?.kind === "add" && <UserEditor passwordAccounts={passwordAccounts} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void refresh() }} />}
    {dialog?.kind === "edit" && <UserEditor user={dialog.user} passwordAccounts={passwordAccounts} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void refresh() }} />}
    {dialog?.kind === "remove" && <RemoveUser user={dialog.user} onClose={() => setDialog(null)} onRemoved={() => { setDialog(null); void refresh() }} />}
  </section>
}

function UserEditor({ user, passwordAccounts, onClose, onSaved }: { user?: MoyaiUser; passwordAccounts: boolean; onClose: () => void; onSaved: () => void }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const sso = user?.signIn === "sso"
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const text = (key: string) => String(form.get(key) ?? "").trim()
    setBusy(true); setError("")
    try {
      if (user) {
        await api.updateUser(user.id, {
          name: text("name"),
          role: text("role") as UserRole,
          ...(sso ? {} : { teamId: text("teamId") || null }),
          ...(text("password") ? { password: String(form.get("password")) } : {}),
        })
      } else {
        await api.createUser({ name: text("name"), email: text("email"), role: text("role") as UserRole, teamId: text("teamId") || null, password: String(form.get("password")) })
      }
      onSaved()
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }}
    title={user ? `Edit ${user.name}` : "Add user"}
    description={user ? sso ? "This person signs in with SSO, so their identity provider manages their email and team." : "Update their details or set a new password."
      : "Create a password account. People in your identity provider can also sign in with SSO without being added here."}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" form="user-editor" disabled={busy}>{busy ? "Saving…" : user ? "Save changes" : "Add user"}</Button></>}>
    <form id="user-editor" className="management-form" onSubmit={submit}>
      <Field label="Full name"><input name="name" defaultValue={user?.name} required maxLength={160} autoFocus /></Field>
      <Field label="Email"><input name="email" type="email" defaultValue={user?.email} required={!user} disabled={Boolean(user)} maxLength={254} /></Field>
      <Field label="Team" hint={sso ? "Comes from the identity provider’s group claim." : "The LiteLLM team ID this person uses."}>
        <input name="teamId" list="settings-teams" defaultValue={user?.teamId ?? ""} disabled={sso} maxLength={255} placeholder="e.g. team-platform" />
      </Field>
      <Field label="Role">
        <select name="role" defaultValue={user?.role ?? "member"}><option value="member">Member</option><option value="admin">Admin</option></select>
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
      setSaved("Single sign-on is ready. People who open Moyai now go straight to your identity provider.")
    } catch (err) { setSaveError(errorMessage(err)) } finally { setBusy(false) }
  }

  async function remove() {
    setBusy(true); setRemoveError("")
    try { setData(await api.clearSso()); setConfirmRemove(false); setSaved(""); setEditing(false) } catch (err) { setRemoveError(errorMessage(err)) } finally { setBusy(false) }
  }

  return <section className="settings-section">
    <PanelHeader title="Single sign-on" description="Let people sign in with your identity provider, such as Okta, Microsoft Entra ID, or Google Workspace. Their group claim decides their LiteLLM team.">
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
          <h2>1. Create an OIDC app in your identity provider</h2>
          <p className="management-muted">Use the authorization code flow and add this sign-in redirect URI.</p>
          <CopyValue label="Sign-in redirect URI" value={settings.callbackUrl} />
        </div>
      </div>
      <form className="settings-card" onSubmit={save} key={settings.updatedAt ?? "new"}>
        <div className="settings-card-body">
          <h2>2. Connect it to Moyai</h2>
          {saveError && <ErrorNotice>{saveError}</ErrorNotice>}
          <div className="settings-form-grid">
            <Field label="Issuer URL" hint="For Okta, this is your org URL or authorization server, such as https://example.okta.com.">
              <input className="management-input" name="issuer" type="url" required defaultValue={settings.issuer} placeholder="https://example.okta.com" />
            </Field>
            <Field label="Client ID"><input className="management-input" name="clientId" required defaultValue={settings.clientId} autoComplete="off" /></Field>
            <Field label="Client secret" hint={settings.hasClientSecret ? "Saved. Leave blank to keep it." : "Leave blank for a public client that uses PKCE only."}>
              <input className="management-input" name="clientSecret" type="password" autoComplete="off" placeholder={settings.hasClientSecret ? "••••••••••••" : ""} />
              {settings.hasClientSecret && <label className="settings-checkbox"><input type="checkbox" name="removeClientSecret" /> Remove the saved secret</label>}
            </Field>
            <Field label="Team claim" hint="The ID token claim that holds the LiteLLM team ID.">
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
