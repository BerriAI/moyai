import { appPath } from "../api"
import React, { useCallback, useEffect, useId, useRef, useState } from "react"
import { ArrowLeft, ArrowRight, BookOpen, CalendarClock, ChevronRight, Gauge, KeyRound, LayoutGrid, Link2, LockKeyhole, Menu, Pencil, Plus, RefreshCw, Search, Shield, Slack, SlidersHorizontal, FileText, Trash2, Users, Wallet, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Checkbox } from "@/components/ui/checkbox"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ApiError, csrfToken } from "../api"
import { useWorkspaceFeatures } from "../workspace-features"
import { updateWorkspaceFeature, type WorkspaceFeatures, getWorkspaceBillingPolicy, updateWorkspaceBillingPolicy, type BillingPolicyEdit } from "../generated/api"
import { getGatewayDefaults, checkConnection, createConnection, listConnections, listSessions, updateConnection, type ConnectionInputWritable, type ConnectionPolicy, type ConnectionView } from "../generated/api"
import { AnalyticsPage } from "../analytics/analytics"
import { ProductAutomationsPage } from "../automations/product-automations"
import { ResponsibilitiesPage } from "./responsibilities"
import { onceUtcInput, onceUtcInstant } from "../automations/product-automation-data"
import { listSettingsUsers, updateProductUserRole, type ProductDirectoryUser, type SettingsAccount } from "../generated/api"
import {
  listLinkedSignIns, startGoogleSignIn, startOktaSignIn, startEntraSignIn,
  checkPersonalSlack, connectExistingGitHubApp, disconnectPersonalSlack, getMe, getPersonalSlack, listGitHubRepositories,
  selectGitHubRepositories, startGitHubConnection, startPersonalSlackOAuth,
} from "../generated/api"
import { MoyaiBrand, SidebarToggle } from "../brand"
import { AppearanceToggle } from "../appearance-toggle"
import { ProductGitLabSetup } from "./product-gitlab-settings"
import { PersonalConnections } from "./personal-connections"
import { ConnectionAttention } from "./connection-attention"
import type { GeneralPreferences } from "./general-preferences"
import {
  checkOrganizationConnection, connectOrganizationConnection, createCredential, createProductMemory, deleteProductMemory,
  disconnectOrganizationConnection, getProductSkill, listCredentials, listOrganizationConnections, listProductMemories,
  listProductSkills, revokeCredential, startOrganizationConnectionOAuth, updateCredential, updateOrganizationConnectionPolicy,
  getSkillLearning, updateSkillLearning,
  updateProductMemory, updateProductMemoryPreferences,
  type CredentialInventory, type CredentialProvider, type CredentialSecretMetadata, type Note as ProductMemoryWriteBody,
  type OrganizationConnection, type ProductMemoryNote as ProductMemoryNoteData, type ProductSaveSecretWritable,
  type ProductSkillDetail, type ProductSkillLibrary, type ProductSkillSummary, type ProductUpdateSecretWritable,
  createSettingsAutomation, createSettingsSecret, createSettingsSkill, createSettingsUser, deleteSettingsAutomation, deleteSettingsMemory,
  deleteSettingsSecret, deleteSettingsSkill, deleteSettingsUser, getSettingsGeneral, getSettingsOverview, listSettingsAutomationLogs,
  listSettingsAutomations, listSettingsMemory, listSettingsSecrets, listSettingsSkills, updateSettingsAutomation, updateSettingsGeneral,
  updateSettingsSecret, updateSettingsSkill, updateSettingsUser, writeSettingsMemory,
  type SecretEditWritable, type SettingsAutomation, type SettingsMemoryFile, type SettingsSecret, type SettingsSkill, type UserEditWritable,
} from "../generated/api"
import { listHistorySessions, type HistorySessionList, type SourcedHistorySession } from "../generated/api"
import "./settings.css"

type SettingsUser = { id: string; name: string; role: string; individual?: boolean }
type SettingsPageProps = { onFeatures: (features: WorkspaceFeatures) => void; user: SettingsUser; page: string; productMode?: "standalone" | "existing"; onNavigate: (page: string) => void; onBack: () => void; onStartPrivateChat: () => void; sidebarCollapsed: boolean; onToggleSidebar: () => void; onPreferences: (preferences: GeneralPreferences) => void }
type Capabilities = { read?: boolean; create?: boolean; update?: boolean; delete?: boolean; roles?: boolean; preferences?: boolean; review?: boolean; reason?: string; runtime_available?: boolean; shared?: boolean; run?: boolean; agent_access?: boolean }
type Collection = { capabilities?: Capabilities; reason?: string }
type CredentialDraft = {
  provider: CredentialProvider["id"]; label: string; name: string; format: "env" | "file"; env_var: string
  scope: string; lifetime: string; root_id: string; expires_at: string; value: string
}
/** UI view of a saved note: editing stays disabled for a truncated preview, and a confirmed repository ID is kept on resave. */
type ProductMemoryNote = ProductMemoryNoteData & { repository_id?: number | null; truncated?: boolean }
/** A row of either directory: native accounts, or product members (who also carry email and role revision). */
type Account = Pick<SettingsAccount, "id" | "username" | "display_name" | "role" | "enabled"> & Partial<Pick<ProductDirectoryUser, "email" | "revision">>
type UserDirectory = { users: Account[]; product: boolean; note?: string } & Collection
async function loadUsers(signal: AbortSignal): Promise<UserDirectory> {
  const { data } = await listSettingsUsers({ signal })
  return "source" in data
    ? { users: data.users, product: true, note: data.note, capabilities: data.capabilities }
    : { users: data.users, product: false, capabilities: data.capabilities }
}
type Connection = ConnectionView
const loadConnections = async (signal: AbortSignal) => (await listConnections({ signal })).data
const loadSessions = async (signal: AbortSignal) => (await listSessions({ signal })).data
const connectionServices = [
  { value: "litellm", label: "LiteLLM Gateway" },
  { value: "github", label: "GitHub" }, { value: "slack", label: "Slack" },
  { value: "linear", label: "Linear" }, { value: "notion", label: "Notion" },
  { value: "mcp", label: "MCP server / gateway" },
] satisfies { value: ConnectionInputWritable["kind"]; label: string }[]
export function connectionInput(values: FormValues, policy: ConnectionPolicy, original?: Connection): ConnectionInputWritable {
  const kind = connectionServices.find(item => item.value === values.kind)?.value
  if (!kind) throw new Error("Choose a supported service.")
  const credential = String(values.credential ?? "")
  const clearCredential = kind === "mcp" && values.clear_credential === true
  let nextPolicy = policy
  if (kind === "litellm") {
    const url = String(values.url ?? "").trim()
    if (!url) throw new Error("Enter the LiteLLM gateway URL.")
    if (original && url !== original.policy.gateway?.url && !credential) {
      throw new Error("Changing the gateway URL requires a replacement key.")
    }
    nextPolicy = { ...policy, mcp: null, gateway: {
      url, skills: values.gateway_skills !== false, mcp: values.gateway_mcp !== false,
    } }
  }
  if (kind === "mcp") {
    const url = String(values.url ?? "").trim()
    if (!url) throw new Error("Enter the MCP server URL.")
    if (clearCredential && credential) throw new Error("Remove the replacement token or uncheck “Clear saved token”.")
    if (original && url !== original.policy.mcp?.url && !credential && !clearCredential) {
      throw new Error("Changing the server URL requires a replacement bearer token or “Clear saved token”.")
    }
    nextPolicy = { ...policy, mcp: { url, transport: "streamable_http" } }
  }
  if (typeof values.use_proactively === "boolean") {
    nextPolicy = {
      ...nextPolicy,
      use_proactively: values.use_proactively && values.shared !== true
        && (kind !== "litellm" || values.gateway_mcp !== false),
    }
  }
  const input: ConnectionInputWritable = {
    name: String(values.name ?? ""), kind, credential,
    shared: kind !== "litellm" && values.shared === true, read_only: values.read_only === true, enabled: values.enabled === true, policy: nextPolicy,
  }
  if (kind === "mcp") input.clear_credential = clearCredential
  return input
}
type Option = { value: string; label: string }
type Resource<T> = { data: T | undefined; loading: boolean; error: string; refresh: () => void }
type FormValues = Record<string, string | number | boolean>
type Field = { name: string; label: string; type?: "text" | "password" | "textarea" | "select" | "checkbox" | "number" | "url"; required?: boolean; hint?: string; options?: Option[]; disabled?: boolean; min?: number; max?: number; minLength?: number; maxLength?: number; pattern?: string }

const destinations = [
  { id: "sign-in", title: "Sign-in", description: "Manage how you sign into this Moyai account.", group: "Preferences", Icon: KeyRound, productOnly: true },
  { id: "general", title: "General", description: "Set your chat preferences.", group: "Preferences", Icon: SlidersHorizontal },
  { id: "skills", title: "Skills", description: "Choose reusable instructions for your chats.", group: "Workflows", Icon: FileText },
  { id: "automations", title: "Automations", description: "Schedule recurring work and review past runs.", group: "Workflows", Icon: CalendarClock },
  { id: "responsibilities", title: "Dot", description: "Ongoing responsibilities and your private inbox.", group: "Workflows", Icon: BookOpen },
  { id: "memory", title: "Memory", description: "Manage what Moyai remembers about your work.", group: "Workflows", Icon: BookOpen },
  { id: "connections", title: "Connections", description: "Choose the accounts Moyai can use in your sessions.", group: "Integrations", Icon: Link2 },
  { id: "personal-slack", title: "Personal Slack", description: "Use your Slack account in private chats with Moyai.", group: "Integrations", Icon: LockKeyhole, productOnly: true },
  { id: "secrets", title: "Secrets", description: "Manage personal and shared service credentials.", group: "Integrations", Icon: KeyRound },
  { id: "admin", title: "Admin settings", description: "Manage workspace-wide settings for Moyai.", group: "Administration", Icon: Shield, admin: true },
  { id: "users", title: "Users", description: "Manage workspace members, roles, and access.", group: "Administration", Icon: Users, admin: true },
  { id: "performance", title: "Performance", description: "Review recorded turn timings across the workspace.", group: "Administration", Icon: Gauge, admin: true },
  { id: "usage", title: "Spend & usage", description: "Review recorded model usage and cost coverage.", group: "Administration", Icon: Wallet, admin: true },
]
const groups = ["Preferences", "Workflows", "Integrations", "Administration"]
const scopeOptions = [{ value: "all", label: "All scopes" }, { value: "personal", label: "Personal" }, { value: "shared", label: "Shared" }, { value: "bundled", label: "Bundled" }]
const scopes = (user: SettingsUser, capabilities?: Capabilities) => scopeOptions.filter(option => option.value === "personal" || (user.role === "admin" && capabilities?.shared === true && option.value === "shared"))
const contains = (query: string, ...values: (string | undefined)[]) => values.join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
const count = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : "Unavailable"
const dateTime = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "Not recorded"
const errorText = (error: unknown) => error instanceof ApiError && error.status === 404
  ? "This settings endpoint is not available on this server."
  : error instanceof Error ? error.message : "The request could not be completed."

const scopeInput = (value: FormValues[string]) => value === "shared" ? "shared" as const : "personal" as const

/** `path` keys the read (and its cache); `load` performs it with a generated SDK call. */
function useResource<T>(path: string | null, load: (signal: AbortSignal) => Promise<T>): Resource<T> {
  const loader = useRef(load)
  loader.current = load
  const [revision, setRevision] = useState(0)
  const [state, setState] = useState<{ path: string | null; data?: T; loading: boolean; error: string }>({ path, loading: Boolean(path), error: "" })
  useEffect(() => {
    if (!path) { setState({ path, loading: false, error: "" }); return }
    const controller = new AbortController()
    setState(previous => ({ path, data: previous.path === path ? previous.data : undefined, loading: true, error: "" }))
    void loader.current(controller.signal).then(
      data => { if (!controller.signal.aborted) setState({ path, data, loading: false, error: "" }) },
      error => { if (!controller.signal.aborted) setState({ path, loading: false, error: errorText(error) }) },
    )
    return () => controller.abort()
  }, [path, revision])
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  return { data: state.path === path ? state.data : undefined, loading: state.path !== path || state.loading, error: state.path === path ? state.error : "", refresh }
}

function useMutation() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const alive = useRef(true)
  const pending = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const run = async (action: () => Promise<unknown>, done: () => void) => {
    if (pending.current) return
    const requestAuth = csrfToken()
    pending.current = true; setBusy(true); setError("")
    try { await action(); if (alive.current && csrfToken() === requestAuth) done() }
    catch (error) {
      if (alive.current && csrfToken() === requestAuth) {
        setError(errorText(error))
        if (error instanceof ApiError && error.status === 403) window.dispatchEvent(new Event("moyai:access-changed"))
      }
    }
    finally { pending.current = false; if (alive.current && csrfToken() === requestAuth) setBusy(false) }
  }
  return { busy, error, run }
}

function Choice({ label, value, onChange, options, disabled, id }: { label: string; value: string; onChange: (value: string) => void; options: Option[]; disabled?: boolean; id?: string }) {
  return <Select value={value} onValueChange={onChange} disabled={disabled}>
    <SelectTrigger id={id} aria-label={label} title={options.find(option => option.value === value)?.label}><SelectValue placeholder={label} /></SelectTrigger>
    <SelectContent className="native-settings-select">{options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
  </Select>
}

function LoadState<T>({ resource, children }: { resource: Resource<T>; children: (data: T) => React.ReactNode }) {
  if (resource.error) return <div className="ns-empty" role="alert"><h2>Unable to load this page</h2><p>{resource.error}</p><Button variant="outline" onClick={resource.refresh}><RefreshCw />Try again</Button></div>
  if (!resource.data) return <p className="ns-muted" role="status">Loading settings…</p>
  return <div aria-busy={resource.loading}>{children(resource.data)}</div>
}

function Toolbar({ search, setSearch, count: total, resource, filter, action }: {
  search: string; setSearch: (value: string) => void; count?: number; resource: { loading: boolean; refresh: () => void }
  filter?: React.ReactNode; action?: React.ReactNode
}) {
  return <div className="ns-toolbar">
    <div className="ns-search"><Search size={16} aria-hidden="true" /><Input type="search" aria-label="Search this list" placeholder="Search…" value={search} onChange={event => setSearch(event.target.value)} />
      {search && <Button type="button" variant="ghost" size="icon-sm" aria-label="Clear search" onClick={() => setSearch("")}><X /></Button>}</div>
    {filter}{total !== undefined && <span className="ns-count">{count(total)}</span>}
    <Button type="button" variant="outline" disabled={resource.loading} onClick={resource.refresh} aria-label="Refresh settings"><RefreshCw size={16} /><span>Refresh</span></Button>
    {action}
  </div>
}

function Empty({ filtered, noun, onClear }: { filtered: boolean; noun: string; onClear: () => void }) {
  return <div className="ns-empty"><h2>{filtered ? `No matching ${noun}` : `No ${noun} yet`}</h2>
    {filtered && <p>Try another search or clear the filters.</p>}
    {filtered && <Button variant="outline" onClick={onClear}>Clear filters</Button>}
  </div>
}

function CapabilityNote({ capabilities, reason }: Collection) {
  return (reason || capabilities?.reason) ? <p className="ns-notice" role="status">{reason || capabilities?.reason}</p>
    : !capabilities ? <p className="ns-notice">Editing is not enabled by this server.</p> : null
}

function RecordTable({ label, headings, children }: { label: string; headings: string[]; children: React.ReactNode }) {
  return <div className="ns-table" role="region" aria-label={label} tabIndex={0}><Table>
    <TableHeader><TableRow>{headings.map(heading => <TableHead key={heading} scope="col">{heading}</TableHead>)}</TableRow></TableHeader>
    <TableBody>{children}</TableBody>
  </Table></div>
}

function Editor({ title, description, fields, initial, onSave, onClose, submitLabel = "Save" }: {
  title: string; description: string; fields: Field[] | ((values: FormValues) => Field[]); initial: FormValues
  onSave: (values: FormValues) => Promise<unknown>; onClose: () => void; submitLabel?: string
}) {
  const [values, setValues] = useState(initial)
  const mutation = useMutation()
  const id = useId()
  const returnFocus = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  return <Dialog open onOpenChange={open => { if (!open && !mutation.busy) onClose() }}>
    <DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current?.focus() }}>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <form onSubmit={event => { event.preventDefault(); void mutation.run(() => onSave(values), onClose) }}>
        <div className="ns-fields">{(typeof fields === "function" ? fields(values) : fields).map((field, index) => {
          const fieldId = `${id}-${field.name}`, hintId = `${fieldId}-hint`
          const change = (value: string | number | boolean) => setValues(previous => ({ ...previous, [field.name]: value }))
          return <div className={`ns-field ${field.type === "checkbox" ? "ns-check" : ""}`} key={field.name}>
            {field.type === "checkbox" ? <><Checkbox id={fieldId} checked={values[field.name] === true} disabled={mutation.busy || field.disabled} aria-describedby={field.hint ? hintId : undefined} onCheckedChange={value => change(value === true)} /><label htmlFor={fieldId}>{field.label}</label></>
              : <><label htmlFor={fieldId}>{field.label}</label>
                {field.type === "textarea" ? <Textarea id={fieldId} rows={8} value={String(values[field.name] ?? "")} required={field.required} maxLength={field.maxLength} disabled={mutation.busy || field.disabled} aria-describedby={field.hint ? hintId : undefined} onChange={event => change(event.target.value)} />
                  : field.type === "select" ? <Choice id={fieldId} label={field.label} value={String(values[field.name] ?? "")} options={field.options ?? []} disabled={mutation.busy || field.disabled} onChange={change} />
                    : <Input id={fieldId} autoFocus={index === 0} type={field.type ?? "text"} value={String(values[field.name] ?? "")} required={field.required} min={field.min} max={field.max} minLength={field.minLength} maxLength={field.maxLength} pattern={field.pattern} disabled={mutation.busy || field.disabled} autoComplete={field.type === "password" ? "new-password" : "off"} aria-describedby={field.hint ? hintId : undefined} onChange={event => change(field.type === "number" && event.target.value !== "" ? Number(event.target.value) : event.target.value)} />}</>}
            {field.hint && <p id={hintId} className="ns-field-hint">{field.hint}</p>}
          </div>
        })}</div>
        {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
        <div className="ns-dialog-actions"><Button type="button" variant="outline" disabled={mutation.busy} onClick={onClose}>Cancel</Button><Button type="submit" disabled={mutation.busy}>{mutation.busy ? "Saving…" : submitLabel}</Button></div>
      </form>
    </DialogContent>
  </Dialog>
}

function Confirm({ title, description, label, onConfirm, onClose }: { title: string; description: string; label: string; onConfirm: () => Promise<unknown>; onClose: () => void }) {
  const mutation = useMutation()
  const returnFocus = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  return <Dialog open onOpenChange={open => { if (!open && !mutation.busy) onClose() }}><DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current?.focus() }}>
    <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
    <div className="ns-dialog-actions"><Button autoFocus variant="outline" disabled={mutation.busy} onClick={onClose}>Cancel</Button><Button variant="destructive" disabled={mutation.busy} onClick={() => void mutation.run(onConfirm, onClose)}>{mutation.busy ? "Saving…" : label}</Button></div>
  </DialogContent></Dialog>
}

function SkillsPage({ user }: { user: SettingsUser }) {
  const resource = useResource("/settings/skills", signal => listSettingsSkills({ signal }).then(({ data }) => data))
  const [search, setSearch] = useState(""), [scope, setScope] = useState("all")
  const [editor, setEditor] = useState<SettingsSkill | "new" | null>(null), [remove, setRemove] = useState<SettingsSkill | null>(null)
  const clear = () => { setSearch(""); setScope("all") }
  return <LoadState resource={resource}>{data => {
    const rows = data.skills.filter(row => contains(search, row.name, row.description, row.content) && (scope === "all" || row.scope === scope))
    return <><CapabilityNote {...data} />
      <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource} filter={<Choice label="Skill scope" value={scope} onChange={setScope} options={scopeOptions} />}
        action={data.capabilities?.create && <Button onClick={() => setEditor("new")}><Plus />New skill</Button>} />
      {rows.length ? <div className="ns-records">{rows.map(row => <article className="ns-record" key={row.id}>
        <div className="ns-record-copy"><div className="ns-record-title"><h2>{row.name}</h2><span className="ns-badge">{row.scope}</span>{!row.enabled && <span className="ns-badge">Disabled</span>}</div><p>{row.description}</p>
          <details><summary>View instructions</summary><pre>{row.content}</pre></details><small>Updated {dateTime(row.updated_at)}</small></div>
        <div className="ns-row-actions">{row.editable && data.capabilities?.update && <Button variant="outline" size="sm" onClick={() => setEditor(row)} aria-label={`Edit ${row.name}`}><Pencil />Edit</Button>}
          {row.editable && data.capabilities?.delete && <Button variant="ghost" size="icon-sm" aria-label={`Delete ${row.name}`} onClick={() => setRemove(row)}><Trash2 /></Button>}</div>
      </article>)}</div> : <Empty filtered={Boolean(search) || scope !== "all"} noun="skills" onClear={clear} />}
      {editor && <Editor title={editor === "new" ? "New skill" : "Edit skill"} description="Instructions are available to the selected scope. Bundled skills are managed by the server." fields={[
        { name: "name", label: "Name", required: true, maxLength: 64, pattern: "[a-z0-9]+(?:-[a-z0-9]+)*", hint: "Lowercase letters and numbers, separated by hyphens." }, { name: "description", label: "Description", required: true, maxLength: 1024 },
        { name: "scope", label: "Scope", type: "select", options: scopes(user, data.capabilities) }, { name: "content", label: "Instructions", type: "textarea", required: true, maxLength: 65536 },
        { name: "enabled", label: "Enable this skill", type: "checkbox" },
      ]} initial={editor === "new" ? { name: "", description: "", scope: "personal", content: "", enabled: true } : { name: editor.name, description: editor.description, scope: editor.scope, content: editor.content, enabled: editor.enabled }}
        onSave={async values => {
          const body = { name: String(values.name), description: String(values.description), content: String(values.content), scope: scopeInput(values.scope), enabled: values.enabled === true }
          if (editor === "new") await createSettingsSkill({ body })
          else await updateSettingsSkill({ path: { identity: editor.id }, body })
          resource.refresh()
        }} onClose={() => setEditor(null)} />}
      {remove && <Confirm title={`Delete ${remove.name}?`} description="This removes the saved skill. Existing conversations are kept." label="Delete skill" onConfirm={async () => { await deleteSettingsSkill({ path: { identity: remove.id } }); resource.refresh() }} onClose={() => setRemove(null)} />}
    </>
  }}</LoadState>
}

function SecretsPage({ user }: { user: SettingsUser }) {
  const resource = useResource("/settings/secrets", async signal => {
    const { data } = await listSettingsSecrets({ signal })
    // Product mode answers with the credential inventory; that mode renders ProductSecretsPage.
    if ("providers" in data) throw new Error("Saved secrets are managed under Credentials.")
    return data
  })
  const [search, setSearch] = useState(""), [scope, setScope] = useState("all")
  const [editor, setEditor] = useState<SettingsSecret | "new" | null>(null), [remove, setRemove] = useState<SettingsSecret | null>(null)
  return <LoadState resource={resource}>{data => {
    const rows = data.secrets.filter(row => contains(search, row.name, row.description) && (scope === "all" || row.scope === scope))
    const editable = (row: SettingsSecret) => row.editable !== false && (row.scope === "personal" || user.role === "admin")
    return <><p className="ns-help">For GitHub, Slack, and other supported services, use <a className="ns-link" href="#settings/connections">Connections</a>.</p>
      <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource} filter={<Choice label="Secret scope" value={scope} onChange={setScope} options={scopeOptions.filter(item => item.value !== "bundled")} />}
        action={data.capabilities?.create && <Button onClick={() => setEditor("new")}><Plus />Add secret</Button>} />
      {rows.length ? <RecordTable label="Saved secrets" headings={["Name", "Scope", "Value", "Updated", "Actions"]}>{rows.map(row => <TableRow key={row.id}>
        <TableCell><strong>{row.name}</strong><small>{row.description}</small></TableCell><TableCell>{row.scope}</TableCell><TableCell><span aria-label="Value hidden">••••••••</span></TableCell><TableCell>{dateTime(row.updated_at)}</TableCell>
        <TableCell><div className="ns-row-actions">{editable(row) && data.capabilities?.update && <Button variant="outline" size="sm" onClick={() => setEditor(row)}>Edit<span className="visually-hidden"> {row.name}</span></Button>}
          {editable(row) && data.capabilities?.delete && <Button variant="ghost" size="icon-sm" aria-label={`Delete ${row.name}`} onClick={() => setRemove(row)}><Trash2 /></Button>}</div></TableCell>
      </TableRow>)}</RecordTable> : <Empty filtered={Boolean(search) || scope !== "all"} noun="secrets" onClear={() => { setSearch(""); setScope("all") }} />}
      {editor && <Editor title={editor === "new" ? "Add secret" : "Edit secret"} description="The value is saved securely and stays hidden after saving." initial={editor === "new" ? { name: "", description: "", scope: "personal", value: "" } : { name: editor.name, description: editor.description, scope: editor.scope, value: "" }} fields={[
        { name: "name", label: "Name", required: true, maxLength: 100, pattern: "[A-Za-z][A-Za-z0-9_.\\-]*", hint: "Start with a letter; use letters, numbers, underscores, dots, or hyphens." }, { name: "description", label: "Description", maxLength: 1000 },
        { name: "scope", label: "Scope", type: "select", options: scopes(user, data.capabilities) },
        { name: "value", label: editor === "new" ? "Secret value" : "Replacement value", type: "password", required: editor === "new", maxLength: 65536, hint: editor === "new" ? "This value will not be displayed again." : "Leave blank to keep the current value." },
      ]} onSave={async values => {
        const fields = { name: String(values.name), description: String(values.description), scope: scopeInput(values.scope) }
        if (editor === "new") await createSettingsSecret({ body: { ...fields, value: String(values.value) } })
        else {
          const body: SecretEditWritable = values.value ? { ...fields, value: String(values.value) } : fields
          await updateSettingsSecret({ path: { identity: editor.id }, body })
        }
        resource.refresh()
      }} onClose={() => setEditor(null)} />}
      {remove && <Confirm title={`Delete ${remove.name}?`} description="Future work that needs this credential may fail until a replacement is saved." label="Delete secret" onConfirm={async () => { await deleteSettingsSecret({ path: { identity: remove.id } }); resource.refresh() }} onClose={() => setRemove(null)} />}
    </>
  }}</LoadState>
}

export function ProductSecretRows({ secrets, providers, capabilities, onEdit, onRevoke }: {
  secrets: CredentialSecretMetadata[]; providers: { id: string; name: string }[]; capabilities?: CredentialInventory["capabilities"]
  onEdit?: (secret: CredentialSecretMetadata) => void; onRevoke?: (secret: CredentialSecretMetadata) => void
}) {
  return <RecordTable label="Saved credentials" headings={["Credential", "Scope", "Lifetime", "Status", "Value", "Actions"]}>{secrets.map(secret => <TableRow key={secret.id}>
    <TableCell><strong>{secret.label}</strong><small>{secret.provider === "generic" ? secret.name : providers.find(provider => provider.id === secret.provider)?.name || secret.provider}</small>
      <small>{secret.format === "aws-sso" ? "AWS SSO login" : secret.format === "file" ? "Credential file" : secret.provider === "generic" ? "Environment variables" : "Provider access"} · Added {dateTime(secret.created_at)}</small>
    </TableCell><TableCell>{secret.scope === "organization" ? "Organization" : "Personal"}</TableCell>
    <TableCell>{secret.lifetime === "session" || secret.scope === "session" ? "This session only" : "Future sessions"}{secret.expires_at && <small>Expires {dateTime(secret.expires_at)}</small>}</TableCell>
    <TableCell>{({ active: "Active", expired: "Expired", invalid: "Needs updating", revoked: "Revoked" } as Record<string, string>)[secret.status] || secret.status}</TableCell>
    <TableCell><span aria-label="Value hidden">••••••••</span></TableCell>
    <TableCell><div className="ns-row-actions">
      {capabilities?.update && secret.can_manage && secret.format !== "aws-sso" && onEdit && <Button variant="outline" size="sm" onClick={() => onEdit(secret)}>Edit<span className="visually-hidden"> {secret.label}</span></Button>}
      {capabilities?.delete && secret.can_manage && onRevoke && <Button variant="ghost" size="sm" onClick={() => onRevoke(secret)}>Revoke access<span className="visually-hidden"> for {secret.label}</span></Button>}
    </div>{secret.format === "aws-sso" && <small>AWS SSO access is renewed through its sign-in flow.</small>}</TableCell>
  </TableRow>)}</RecordTable>
}
type CredentialRootSession = Pick<SourcedHistorySession, "id" | "source" | "title" | "parent_session_id" | "deleted" | "deleting">
/** One page of session-lifetime credential roots from the history listing. */
function useHistoryRoots(enabled: boolean, cursor: string | null) {
  const [revision, setRevision] = useState(0)
  const key = enabled ? `${revision}:${cursor ?? ""}` : null
  const [state, setState] = useState<{ key: string | null; data?: HistorySessionList; error: string }>({ key: null, error: "" })
  useEffect(() => {
    if (key === null) return
    const controller = new AbortController()
    void listHistorySessions({ query: { source: "all", limit: 100, cursor: cursor ?? undefined }, signal: controller.signal }).then(
      ({ data }) => { if (!controller.signal.aborted) setState({ key, data, error: "" }) },
      error => { if (!controller.signal.aborted) setState({ key, error: errorText(error) }) },
    )
    return () => controller.abort()
  }, [key])
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  const current = state.key === key
  return { data: current ? state.data : undefined, loading: key !== null && !current, error: current ? state.error : "", refresh }
}

export function productCredentialRoot(session: { id: string; source: string }): string {
  if (session.source === "legacy" && /^[0-9a-f]{32}$/.test(session.id)) return session.id
  if (session.source === "native" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(session.id)) return `native:${session.id}`
  throw new Error("Choose an available session from the list.")
}
const credentialScope = (value: string): value is "personal" | "organization" => value === "personal" || value === "organization"
const credentialLifetime = (value: string): value is "persistent" | "session" => value === "persistent" || value === "session"
export function productCredentialBody(draft: CredentialDraft, existing: CredentialSecretMetadata, clientId: string): ProductUpdateSecretWritable
export function productCredentialBody(draft: CredentialDraft, existing: undefined, clientId: string): ProductSaveSecretWritable
export function productCredentialBody(draft: CredentialDraft, existing: CredentialSecretMetadata | undefined, clientId: string): ProductUpdateSecretWritable | ProductSaveSecretWritable {
  const { scope, lifetime } = draft
  if (!credentialScope(scope)) throw new Error("Choose who can use this credential.")
  if (!credentialLifetime(lifetime)) throw new Error("Choose this session or future sessions.")
  if (draft.lifetime === "session" && !/^(?:[0-9a-f]{32}|native:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(draft.root_id)) throw new Error("Choose a session for session-only access.")
  if (!draft.label.trim() || draft.label.trim().length > 80) throw new Error("Use a credential name between 1 and 80 characters.")
  const fields = { label: draft.label.trim(), scope, lifetime, root_id: lifetime === "session" ? draft.root_id : "", expires_at: draft.expires_at }
  if (existing) {
    if (existing.format === "aws-sso") throw new Error("Renew AWS SSO access through its sign-in flow.")
    return { revision: existing.revision, ...fields, ...(draft.value ? { value: draft.value } : {}) }
  }
  if (!draft.value) throw new Error("Provide the credential value.")
  return { provider: draft.provider, ...fields, value: draft.value, client_id: clientId, ...(draft.provider === "generic" ? { name: draft.name.trim(), format: draft.format, env_var: draft.format === "file" ? draft.env_var.trim() : "" } : {}) }
}
function ProductSecretsPage({ user }: { user: SettingsUser }) {
  const resource = useResource("/credentials", signal => listCredentials({ signal }).then(({ data }) => data))
  const [search, setSearch] = useState(""), [scope, setScope] = useState("all")
  const [editor, setEditor] = useState<{ secret?: CredentialSecretMetadata; onePassword?: boolean } | null>(null), [revoke, setRevoke] = useState<CredentialSecretMetadata | null>(null)
  return <LoadState resource={resource}>{data => {
    const rows = data.secrets.filter(secret => contains(search, secret.label, secret.name, secret.provider) && (scope === "all" || (secret.scope === "organization" ? "organization" : "personal") === scope))
    return <>
      {!data.capabilities && <p className="ns-notice">You can view saved credentials, but editing is unavailable.</p>}
      {data.capabilities?.native_execution === false && <p className="ns-notice">Saved credentials are currently unavailable to tasks.</p>}
      <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource} filter={<Choice label="Credential scope" value={scope} onChange={setScope} options={[{ value: "all", label: "All scopes" }, { value: "personal", label: "Personal" }, { value: "organization", label: "Organization" }]} />}
        action={data.capabilities?.create && <><Button variant="outline" onClick={() => {
          const saved = data.secrets.filter(secret => secret.provider === "generic" && secret.name === "1password-shared" && secret.format === "env")
          if (saved.length === 1 && saved[0].can_manage) setEditor({ secret: saved[0], onePassword: true })
          else if (!saved.length) setEditor({ onePassword: true })
          else { setSearch("1password-shared"); setScope("all") }
        }}>Connect 1Password</Button><Button onClick={() => setEditor({})}><Plus />Add credential</Button></>} />
      {rows.length ? <ProductSecretRows secrets={rows} providers={data.providers} capabilities={data.capabilities} onEdit={secret => setEditor({ secret, onePassword: secret.name === "1password-shared" && secret.format === "env" })} onRevoke={setRevoke} /> : <Empty filtered={Boolean(search) || scope !== "all"} noun="saved credentials" onClear={() => { setSearch(""); setScope("all") }} />}
      {editor && (editor.secret ? data.capabilities?.update && editor.secret.can_manage : data.capabilities?.create) && <ProductCredentialEditor key={editor.secret?.id || (editor.onePassword ? "1password" : "new")} user={user} inventory={data} existing={editor.secret} onePassword={editor.onePassword} onClose={() => setEditor(null)} onSaved={resource.refresh} />}
      {revoke && data.capabilities?.delete && revoke.can_manage && <Confirm title={`Revoke ${revoke.label}?`} description="Future tasks cannot use this saved access. The credential is not revoked at its provider, and existing conversations are retained." label="Revoke access"
        onConfirm={async () => { await revokeCredential({ path: { identity: revoke.id } }); resource.refresh() }} onClose={() => setRevoke(null)} />}
    </>
  }}</LoadState>
}

function ProductCredentialEditor({ user, inventory, existing, onePassword, onClose, onSaved }: {
  user: SettingsUser; inventory: CredentialInventory; existing?: CredentialSecretMetadata; onePassword?: boolean; onClose: () => void; onSaved: () => void
}) {
  const mutation = useMutation(), id = useId(), clientId = useRef(crypto.randomUUID())
  const opener = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  const [draft, setDraft] = useState<CredentialDraft>({
    provider: existing ? inventory.providers.find(item => item.id === existing.provider)?.id ?? "generic" : onePassword ? "generic" : inventory.providers[0]?.id ?? "generic",
    label: existing?.label || (onePassword ? "1Password Shared" : ""), name: existing?.name || (onePassword ? "1password-shared" : ""),
    format: existing?.format === "file" ? "file" : "env", env_var: existing?.env_var || "", scope: existing ? existing.scope === "session" ? "personal" : existing.scope : "",
    lifetime: existing?.lifetime || (existing ? existing.scope === "session" ? "session" : "persistent" : ""), root_id: existing?.root_id || "", expires_at: existing?.expires_at || "", value: "",
  })
  const [expiry, setExpiry] = useState(onceUtcInput(existing?.expires_at || null))
  const [variables, setVariables] = useState<{ key: string; value: string; id: string }[]>([{ key: onePassword ? "OP_SERVICE_ACCOUNT_TOKEN" : "", value: "", id: crypto.randomUUID() }])
  const file = useRef<HTMLInputElement>(null)
  const [cursor, setCursor] = useState<string | null>(null), [savedRoots, setSavedRoots] = useState<CredentialRootSession[]>([])
  const roots = useHistoryRoots(draft.lifetime === "session", cursor)
  useEffect(() => { if (roots.error) setSavedRoots([]) }, [roots.error])
  const rootRows = roots.error ? [] : [...new Map([...savedRoots, ...roots.data?.sessions ?? []].map(row => [`${row.source}:${row.id}`, row])).values()]
  const rootOptions = rootRows.filter(row => !row.parent_session_id && !row.deleted && !row.deleting).flatMap(row => {
    try { return [{ value: productCredentialRoot(row), label: `${row.title} · ${row.source === "legacy" ? "Saved history" : "Current session"}` }] } catch { return [] }
  })
  if (existing?.root_id && !rootOptions.some(option => option.value === existing.root_id)) rootOptions.unshift({ value: existing.root_id, label: "Previously saved session" })
  const change = (patch: Partial<CredentialDraft>) => setDraft(previous => ({ ...previous, ...patch }))
  const generic = draft.provider === "generic", supportedScopes = inventory.capabilities?.scopes ?? []
  const provider = inventory.providers.find(item => item.id === draft.provider)
  let setup: string | undefined
  try { if (provider?.setup_url?.startsWith("https://")) setup = productRedirect(provider.setup_url, location.origin) } catch {}
  return <Dialog open onOpenChange={open => { if (!open && !mutation.busy) onClose() }}><DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); if (opener.current?.isConnected) opener.current.focus() }}>
    <DialogHeader><DialogTitle>{existing ? "Edit saved access" : onePassword ? "Connect 1Password Shared" : "Save a credential"}</DialogTitle><DialogDescription>Choose who can use this credential and how long it stays available.</DialogDescription></DialogHeader>
    <form className="ns-fields" onSubmit={event => { event.preventDefault(); void mutation.run(async () => {
      let value = draft.value
      if (generic && draft.format === "env") {
        const used = variables.filter(variable => variable.key || variable.value)
        if (used.some(variable => variable.value)) {
          if (used.some(variable => !/^[A-Z_][A-Z0-9_]{0,127}$/.test(variable.key) || !variable.value)) throw new Error("Give every environment variable a valid name and value.")
          if (new Set(used.map(variable => variable.key)).size !== used.length) throw new Error("Use each environment variable name only once.")
          value = JSON.stringify(Object.fromEntries(used.map(variable => [variable.key, variable.value])))
        } else value = ""
      }
      if (generic && draft.format === "file") {
        const selected = file.current?.files?.[0]
        if (selected && selected.size > 131072) throw new Error("Choose a UTF-8 credential file of at most 128 KB.")
        value = selected ? await selected.text() : ""
        if (value.includes("\0")) throw new Error("Choose a UTF-8 text credential file without NUL characters.")
      }
      const saved = { ...draft, value, expires_at: expiry ? onceUtcInstant(expiry) : "" }
      const save = existing
        ? (body => () => updateCredential({ path: { identity: existing.id }, body }))(productCredentialBody(saved, existing, clientId.current))
        : (body => () => createCredential({ body }))(productCredentialBody(saved, undefined, clientId.current))
      if (!supportedScopes.includes(draft.scope) || (draft.scope === "organization" && user.role !== "admin")) throw new Error("This sign-in cannot save credentials in the selected scope.")
      if (!inventory.capabilities?.lifetimes.includes(draft.lifetime)) throw new Error("This credential lifetime is not supported.")
      await save()
    }, () => { setDraft(previous => ({ ...previous, value: "" })); setVariables([]); if (file.current) file.current.value = ""; onSaved(); onClose() }) }}>
      {onePassword && <p className="ns-help">Use a 1Password service account with access to the Shared vault. Choose Organization to share this access with teammates.</p>}
      <div className="ns-field"><label htmlFor={`${id}-provider`}>Service</label><Choice id={`${id}-provider`} label="Credential service" value={draft.provider} disabled={mutation.busy || Boolean(existing) || Boolean(onePassword)} options={inventory.providers.map(item => ({ value: item.id, label: item.name }))} onChange={value => { const selected = inventory.providers.find(item => item.id === value); if (!selected) return; change({ provider: selected.id, value: "", name: "", format: "env", env_var: "" }); setVariables([{ key: "", value: "", id: crypto.randomUUID() }]) }} /></div>
      {setup && <a className="ns-link" href={setup} target="_blank" rel="noreferrer">Provider setup guide</a>}
      <div className="ns-field"><label htmlFor={`${id}-label`}>Display name</label><Input id={`${id}-label`} autoFocus required maxLength={80} disabled={mutation.busy} value={draft.label} onChange={event => change({ label: event.target.value })} /></div>
      {generic && <>
        <div className="ns-field"><label htmlFor={`${id}-name`}>Service or capability name</label><Input id={`${id}-name`} required maxLength={80} disabled={mutation.busy || Boolean(existing) || Boolean(onePassword)} value={draft.name} onChange={event => change({ name: event.target.value })} /></div>
        <div className="ns-field"><label htmlFor={`${id}-format`}>Credential format</label><Choice id={`${id}-format`} label="Credential format" value={draft.format} disabled={mutation.busy || Boolean(existing) || Boolean(onePassword)} onChange={value => { change({ format: value as "env" | "file", value: "" }); setVariables([{ key: "", value: "", id: crypto.randomUUID() }]) }} options={[{ value: "env", label: "Environment variables" }, { value: "file", label: "Credential file" }]} /></div>
        {draft.format === "file" ? <>
          <div className="ns-field"><label htmlFor={`${id}-envvar`}>Environment variable for the file path</label><Input id={`${id}-envvar`} required maxLength={128} pattern="[A-Z_][A-Z0-9_]*" disabled={mutation.busy || Boolean(existing)} value={draft.env_var} onChange={event => change({ env_var: event.target.value })} /></div>
          <div className="ns-field"><label htmlFor={`${id}-file`}>{existing ? "Replacement credential file" : "Credential file"}</label><Input id={`${id}-file`} ref={file} type="file" required={!existing} disabled={mutation.busy} /><p className="ns-field-hint">UTF-8 text, up to 128 KB. Its contents are never displayed here.</p></div>
        </> : <fieldset className="ns-fields"><legend>{existing ? "Replacement environment variables" : "Environment variables"}</legend>
          {variables.map((variable, index) => <div className="ns-credential-variable" key={variable.id}>
            <div className="ns-field"><label htmlFor={`${id}-key-${index}`}>Variable name</label><Input id={`${id}-key-${index}`} value={variable.key} maxLength={128} autoComplete="off" disabled={mutation.busy || Boolean(onePassword)} onChange={event => setVariables(previous => previous.map(item => item.id === variable.id ? { ...item, key: event.target.value } : item))} /></div>
            <div className="ns-field"><label htmlFor={`${id}-value-${index}`}>{onePassword ? "Service account token" : "Secret value"}</label><Input id={`${id}-value-${index}`} type="password" autoComplete="off" value={variable.value} disabled={mutation.busy} onChange={event => setVariables(previous => previous.map(item => item.id === variable.id ? { ...item, value: event.target.value } : item))} /></div>
            {!onePassword && <Button type="button" variant="ghost" size="icon-sm" disabled={mutation.busy || variables.length === 1} aria-label={`Remove variable ${index + 1}`} onClick={() => setVariables(previous => previous.filter(item => item.id !== variable.id))}><Trash2 size={16} /></Button>}
          </div>)}
          {!onePassword && <Button type="button" variant="outline" disabled={mutation.busy} onClick={() => setVariables(previous => [...previous, { key: "", value: "", id: crypto.randomUUID() }])}>Add environment variable</Button>}
        </fieldset>}
      </>}
      {!generic && <div className="ns-field"><label htmlFor={`${id}-token`}>{existing ? "Replacement API key" : "API key"}</label><Input id={`${id}-token`} type="password" autoComplete="off" required={!existing} disabled={mutation.busy} value={draft.value} onChange={event => change({ value: event.target.value })} /></div>}
      {existing && <p className="ns-field-hint">Leave replacement values blank to keep the saved value. A supplied environment map replaces the complete saved map.</p>}
      <div className="ns-field"><label htmlFor={`${id}-scope`}>Who can use this credential?</label><Choice id={`${id}-scope`} label="Credential sharing" value={draft.scope} disabled={mutation.busy} options={supportedScopes.filter(scope => scope !== "organization" || user.role === "admin").map(scope => ({ value: scope, label: scope === "organization" ? "Organization · Everyone" : "Personal · My requests" }))} onChange={value => change({ scope: value })} /><p className="ns-field-hint">Personal credentials work in your private web chats. Shared chats and Slack tasks need organization credentials.</p></div>
      {!supportedScopes.includes("personal") && <p className="ns-field-hint">Sign in with your individual work account to save personal credentials.</p>}
      <div className="ns-field"><label htmlFor={`${id}-lifetime`}>When can it be used?</label><Choice id={`${id}-lifetime`} label="Credential lifetime" value={draft.lifetime} disabled={mutation.busy} options={(inventory.capabilities?.lifetimes || []).map(value => ({ value, label: value === "session" ? "This session only" : "Across future sessions" }))} onChange={value => change({ lifetime: value })} /></div>
      {draft.lifetime === "session" && <div className="ns-field"><label htmlFor={`${id}-root`}>Session</label><Choice id={`${id}-root`} label="Credential session" value={draft.root_id} disabled={mutation.busy || roots.loading} options={rootOptions} onChange={value => change({ root_id: value })} /><p className="ns-field-hint">Choose the chat that needs this credential.</p>
        {roots.loading && <p role="status">Loading sessions…</p>}{roots.error && <p className="ns-error" role="alert">{roots.error}<Button type="button" variant="outline" onClick={roots.refresh}>Retry sessions</Button></p>}
        {roots.data?.next_cursor && <Button type="button" variant="outline" disabled={roots.loading || mutation.busy} onClick={() => { setSavedRoots(rootRows); setCursor(roots.data!.next_cursor!) }}>Load more sessions</Button>}
      </div>}
      <div className="ns-field"><label htmlFor={`${id}-expiry`}>Provider expiry (optional, UTC)</label><Input id={`${id}-expiry`} type="datetime-local" step={1} disabled={mutation.busy} value={expiry} onChange={event => setExpiry(event.target.value)} /><p className="ns-field-hint">Leave blank if the provider expiry is unknown. Session-only access does not change the provider’s expiry.</p></div>
      {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
      <div className="ns-dialog-actions"><Button type="button" variant="outline" disabled={mutation.busy} onClick={onClose}>Cancel</Button><Button type="submit" disabled={mutation.busy}>{mutation.busy ? "Saving…" : "Save credential"}</Button></div>
    </form>
  </DialogContent></Dialog>
}

function MemoryPage() {
  const [namespace, setNamespace] = useState("")
  const resource = useResource(`/settings/memory${namespace ? `?${new URLSearchParams({ namespace })}` : ""}`, signal => listSettingsMemory({ query: namespace ? { namespace } : undefined, signal }).then(({ data }) => data))
  const [options, setOptions] = useState<Option[]>([])
  const [search, setSearch] = useState("")
  const [editor, setEditor] = useState<SettingsMemoryFile | "new" | null>(null), [remove, setRemove] = useState<SettingsMemoryFile | null>(null)
  useEffect(() => { if (resource.data) setOptions(resource.data.namespaces.map(item => ({ value: item.id, label: item.label }))) }, [resource.data])
  return <>
    {options.length > 0 && <div className="ns-scope-picker"><label htmlFor="memory-namespace">Memory namespace</label><Choice id="memory-namespace" label="Memory namespace" value={namespace || resource.data?.namespace || resource.data?.default_namespace || options[0].value} onChange={value => { setNamespace(value); setEditor(null); setRemove(null) }} options={options} /></div>}
    <LoadState resource={resource}>{data => {
      const rows = data.memories.filter(row => contains(search, row.path, row.content))
      return <><CapabilityNote {...data} />{data.truncated && <p className="ns-notice">Showing the first {count(data.memories.length)} memory files in this namespace. Additional files are not included in this list.</p>}<Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource}
        action={data.capabilities?.create && <Button onClick={() => setEditor("new")}><Plus />Add memory</Button>} />
        {rows.length ? <div className="ns-records">{rows.map(row => <article key={`${row.namespace}/${row.path}`} className="ns-record">
          <div className="ns-record-copy"><h2>{row.path}</h2><details><summary>View memory</summary><pre>{row.content}</pre></details>{row.truncated && <p>This preview is truncated. Editing is unavailable to avoid overwriting unseen content.</p>}</div>
          <div className="ns-row-actions">{data.capabilities?.update && !row.truncated && <Button size="sm" variant="outline" onClick={() => setEditor(row)}>Edit<span className="visually-hidden"> {row.path}</span></Button>}
            {data.capabilities?.delete && <Button size="icon-sm" variant="ghost" aria-label={`Delete ${row.path}`} onClick={() => setRemove(row)}><Trash2 /></Button>}</div>
        </article>)}</div> : <Empty filtered={Boolean(search)} noun="memories" onClear={() => setSearch("")} />}
        {editor && <Editor title={editor === "new" ? "Add memory" : "Edit memory"} description="Changes apply to the selected namespace. A newer saved version will not be overwritten." initial={{ path: editor === "new" ? "" : editor.path, content: editor === "new" ? "" : editor.content }} fields={[
          { name: "path", label: "Path", required: true, disabled: editor !== "new", pattern: "(?!.*\\.\\.)[A-Za-z0-9_][A-Za-z0-9_.\\-]{0,199}\\.md", maxLength: 203, hint: "Use a Markdown filename such as preferences.md, without directory segments." },
          { name: "content", label: "Memory content", type: "textarea", required: true, maxLength: 65536 },
        ]} onSave={async values => { await writeSettingsMemory({ query: { namespace: editor === "new" ? data.namespace : editor.namespace, path: String(values.path) }, body: { content: String(values.content), version: editor === "new" ? null : editor.version } }); resource.refresh() }} onClose={() => setEditor(null)} />}
        {remove && <Confirm title={`Delete ${remove.path}?`} description="This removes the saved memory from this namespace. Existing conversations are kept." label="Delete memory" onConfirm={async () => { await deleteSettingsMemory({ query: { namespace: remove.namespace, path: remove.path, ...(remove.version ? { version: remove.version } : {}) } }); resource.refresh() }} onClose={() => setRemove(null)} />}
      </>
    }}</LoadState>
  </>
}

const productMemoryKinds: { value: ProductMemoryNote["kind"]; label: string }[] = [{ value: "preference", label: "Preference" }, { value: "feedback", label: "Correction" }, { value: "project", label: "Project context" }, { value: "reference", label: "Reference" }]
export function productMemorySourceLink(source: ProductMemoryNote["source"]): string | undefined {
  if (!source?.session_id || !source.url) return
  const hash = source.engine === "legacy" && /^[0-9a-f]{32}$/.test(source.session_id) ? `#run=${source.session_id}`
    : source.engine === "native" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(source.session_id) ? `#${source.session_id}` : undefined
  return hash && (source.url === hash || source.url === `/${hash}`) ? hash : undefined
}
/** Render canonical personal notes without flattening them into Harness filenames. */
export function ProductMemoryNotes({ notes, capabilities, onEdit, onRemove }: {
  notes: ProductMemoryNote[]; capabilities?: Capabilities; onEdit: (note: ProductMemoryNote) => void; onRemove: (note: ProductMemoryNote) => void
}) {
  return <div className="ns-records">{notes.map(note => {
    const expires = note.expires_at ? Date.parse(note.expires_at) : NaN
    const sourceLink = productMemorySourceLink(note.source)
    return <article className="ns-record" key={note.id}><div className="ns-record-copy">
      <div className="ns-record-title"><h2>{note.title}</h2><span className="ns-badge">{productMemoryKinds.find(kind => kind.value === note.kind)?.label ?? note.kind}</span>
        {note.source?.visibility === "private" && <span className="ns-badge">Private chats only</span>}
        {Number.isFinite(expires) && expires <= Date.now() && <span className="ns-badge">Expired</span>}</div>
      {note.review_required && <p className="ns-notice">This note’s source needs review. It is excluded from automatic recall. Review and save it to confirm the content, or delete it.</p>}
      <details><summary>View memory</summary><pre>{note.content}</pre></details>
      <p>{note.repo_url || (note.source?.visibility === "private" ? "Across your private chats" : "Across your sessions")}</p><small>Updated {dateTime(note.updated_at)}{note.expires_at ? ` · Expires ${dateTime(note.expires_at)}` : ""}</small>
      {(note.source?.quote || note.source?.evidence || sourceLink) && <details><summary>Why this was saved</summary>{(note.source?.quote || note.source?.evidence) && <pre>{note.source.quote || note.source.evidence}</pre>}{note.source?.scope && <p>{note.source.scope}</p>}{sourceLink && <a className="ns-link" href={sourceLink}>Open original session</a>}</details>}
      {note.truncated && <p>The preview is incomplete. Editing is unavailable to protect unseen content.</p>}
    </div><div className="ns-row-actions">
      {capabilities?.update && !note.truncated && <Button variant="outline" size="sm" onClick={() => onEdit(note)}>Review & edit<span className="visually-hidden"> {note.title}</span></Button>}
      {capabilities?.delete && <Button variant="ghost" size="sm" onClick={() => onRemove(note)}>Delete<span className="visually-hidden"> {note.title}</span></Button>}
    </div></article>
  })}</div>
}

export function productMemoryWrite(note: ProductMemoryNote | undefined, values: FormValues, requestId: string): ProductMemoryWriteBody {
  const kind = productMemoryKinds.find(item => item.value === values.kind)?.value
  if (!kind) throw new Error("Choose a memory type.")
  const normalizeRepository = (value: string) => value.trim().replace(/\/$/, "").replace(/\.git$/, "").toLowerCase()
  const sameRepository = note && normalizeRepository(note.repo_url) === normalizeRepository(String(values.repo_url || ""))
  return {
    key: note?.key || `note-${requestId.toLowerCase()}`, title: String(values.title), content: String(values.content),
    kind, repo_url: String(values.repo_url || ""), revision: note?.revision ?? 0, request_id: requestId,
    ...(note?.repository_id && sameRepository ? { repository_id: note.repository_id } : {}),
  }
}
function ProductMemoryPage() {
  const resource = useResource("/product/memory", signal => listProductMemories({ signal }).then(({ data }) => data))
  const [search, setSearch] = useState("")
  const [editor, setEditor] = useState<{ note?: ProductMemoryNote; requestId: string } | null>(null)
  const [remove, setRemove] = useState<ProductMemoryNote | null>(null)
  const mutation = useMutation()
  const request = async (call: () => Promise<unknown>) => {
    try { return await call() }
    catch (reason) {
      if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) { setEditor(null); setRemove(null); resource.refresh() }
      throw reason
    }
  }
  return <LoadState resource={resource}>{data => {
    if (data.source !== "canonical") return <p className="ns-error" role="alert">Your saved memories could not be loaded. Refresh to try again.</p>
    if (data.capabilities.read !== true) return <div className="ns-empty"><Shield /><h2>Personal memory is unavailable for this sign-in</h2><p>{data.note || "Use an individual sign-in to view your personal memory."}</p><Button variant="outline" onClick={resource.refresh}>Check access again</Button></div>
    if (!data.preferences || data.scope?.kind !== "personal") return <p className="ns-error" role="alert">Your memory preferences could not be loaded. Refresh to try again.</p>
    const prefs = data.preferences, rows = data.memories.filter(row => contains(search, row.title, row.content, row.repo_url))
    const unavailable = data.runtime && [
      prefs.enabled && !data.runtime.recall && "Using saved memories",
      prefs.enabled && prefs.auto_save && !data.runtime.auto_save && "Automatic saving",
      prefs.enabled && data.review?.enabled && !data.runtime.background_review && "Background review",
    ].filter(Boolean)
    return <>
      {prefs.enabled && !data.runtime ? <p className="ns-notice" role="status">Memory availability could not be checked. Your saved notes are shown below.</p>
        : unavailable && unavailable.length > 0 && <p className="ns-notice" role="status">Currently unavailable: {unavailable.join(", ")}. Your saved notes are kept.</p>}
      <section className="ns-record"><div className="ns-record-copy"><h2>Memory preferences</h2><p>{!prefs.enabled ? "Memory is paused. Your saved notes are kept." : data.runtime?.recall ? "Moyai can use these notes in future chats." : "Choose how memories are saved."}</p>
        <p>Notes learned in private chats are used only in your private chats.</p>
        {data.review?.latest && <small>Last review: {data.review.latest.status} · {dateTime(data.review.latest.updated_at)}</small>}
      </div><div className="ns-memory-controls">
        <Choice label="How new memories are saved" value={prefs.auto_save ? "auto" : "manual"} disabled={!data.capabilities.preferences || mutation.busy || !prefs.enabled}
          options={[{ value: "auto", label: "Save automatically" }, { value: "manual", label: "Save manually" }]}
          onChange={value => void mutation.run(() => request(() => updateProductMemoryPreferences({ body: { enabled: prefs.enabled, auto_save: value === "auto", revision: prefs.revision } })), resource.refresh)} />
        {data.capabilities.preferences && <Button variant="outline" disabled={mutation.busy} onClick={() => void mutation.run(() => request(() => updateProductMemoryPreferences({ body: { enabled: !prefs.enabled, auto_save: prefs.auto_save, revision: prefs.revision } })), resource.refresh)}>{prefs.enabled ? "Pause memory" : "Resume memory"}</Button>}</div></section>
      {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
      <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource} action={data.capabilities.create && <Button onClick={() => setEditor({ requestId: crypto.randomUUID() })}><Plus />Add memory</Button>} />
      {rows.length ? <ProductMemoryNotes notes={rows} capabilities={data.capabilities} onEdit={note => setEditor({ note, requestId: crypto.randomUUID() })} onRemove={setRemove} /> : <Empty filtered={Boolean(search)} noun="memories" onClear={() => setSearch("")} />}
      {editor && (editor.note ? data.capabilities.update && !editor.note.truncated : data.capabilities.create) && <Editor title={editor.note ? "Edit memory" : "Add memory"} description={editor.note?.source?.visibility === "private" ? "This note is used only in your private chats. Editing keeps it private." : "Keep one useful idea per note."}
        initial={{ title: editor.note?.title ?? "", content: editor.note?.content ?? "", kind: editor.note?.kind ?? "preference", repo_url: editor.note?.repo_url ?? "" }}
        fields={[{ name: "title", label: "Title", required: true, minLength: 3, maxLength: 120 }, { name: "kind", label: "Type", type: "select", options: productMemoryKinds },
          { name: "content", label: "What should Moyai remember?", type: "textarea", required: true, minLength: 3 },
          { name: "repo_url", label: "Repository (optional)", type: "url", maxLength: 240, hint: "Use a GitHub repository URL, or leave blank for context across your sessions. Editing project context or a reference refreshes its expiry." }]}
        onSave={async values => {
          const body = productMemoryWrite(editor.note, values, editor.requestId), note = editor.note
          await request(() => note ? updateProductMemory({ path: { note_id: note.id }, body }) : createProductMemory({ body })); resource.refresh()
        }} onClose={() => setEditor(null)} />}
      {remove && data.capabilities.delete && <Confirm title={`Delete ${remove.title}?`} description="This stops future recall of the note. Existing conversations and backups are retained." label="Delete memory"
        onConfirm={async () => { await request(() => deleteProductMemory({ path: { note_id: remove.id }, body: { revision: remove.revision } })); resource.refresh() }} onClose={() => setRemove(null)} />}
    </>
  }}</LoadState>
}

export function productSkillFileUrl(id: string, path: string, revision: number): string | undefined {
  if (!/^[0-9a-f]{32}$/.test(id) || !path || /[\\\u0000-\u001f\u007f]/.test(path) || !Number.isSafeInteger(revision) || revision < 1) return
  const parts = path.split("/")
  if (parts.some(part => !part || part === "." || part === "..")) return
  return appPath(`/api/product/skills/${encodeURIComponent(id)}/files/${parts.map(encodeURIComponent).join("/")}?revision=${revision}`)
}
export function ProductSkillRows({ skills, onView }: { skills: ProductSkillSummary[]; onView: (skill: ProductSkillSummary) => void }) {
  return <div className="ns-records">{skills.map(skill => <article className="ns-record" key={skill.id}><FileText className="ns-record-icon" aria-hidden="true" />
    <div className="ns-record-copy"><div className="ns-record-title"><h2>{skill.name}</h2><span className="ns-badge">{skill.scope === "organization" ? "Organization" : "Personal"}</span>{skill.archived && <span className="ns-badge">Archived</span>}</div>
      <p>{skill.description}</p><small>Saved reference: /{skill.reference} · Updated {dateTime(skill.updated_at)}</small></div>
    <Button size="sm" variant="outline" onClick={() => onView(skill)}>View instructions<span className="visually-hidden"> for {skill.name}</span></Button>
  </article>)}</div>
}
function ProductSkillDialog({ skill, onClose }: { skill: ProductSkillSummary; onClose: () => void }) {
  const resource = useResource<ProductSkillDetail>(`/product/skills/${encodeURIComponent(skill.id)}`, signal => getProductSkill({ path: { skill_id: skill.id }, signal }).then(({ data }) => data))
  const opener = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); if (opener.current?.isConnected) opener.current.focus() }}>
    <DialogHeader><DialogTitle>{skill.name}</DialogTitle><DialogDescription>Type / in a chat to choose this skill.</DialogDescription></DialogHeader>
    <LoadState resource={resource}>{detail => <><div className="ns-field"><label>Saved instructions<Textarea readOnly aria-label="Saved skill instructions" value={detail.instructions} rows={12} /></label></div>{detail.files.length > 0 && <section><h3>Supporting files</h3><ul className="ns-supporting-files">{detail.files.map(file => {
      const href = productSkillFileUrl(detail.id, file.path, detail.revision)
      return <li key={file.path}>{href ? <a className="ns-link" href={href} download>{file.path}</a> : <span>{file.path} · Download unavailable</span>}<small> · {file.size.toLocaleString()} bytes</small></li>
    })}</ul></section>}</>}</LoadState>
    <Button variant="outline" onClick={onClose}>Close</Button>
  </DialogContent></Dialog>
}
function SkillLearningControls() {
  const resource = useResource("/product/skill-learning", signal => getSkillLearning({ signal }).then(({ data }) => data))
  const mutation = useMutation()
  return <section aria-label="Automatic skill learning">
    <div className="ns-section-heading"><h2>Automatic skill learning</h2><Button variant="ghost" size="sm" onClick={resource.refresh} disabled={resource.loading}>Refresh learning status</Button></div>
    <p className="ns-help">Save useful procedures from completed web chats and reuse relevant lessons in later chats. Manually edited skills stay under your control.</p>
    <LoadState resource={resource}>{data => <>
      {!data.available && <p className="ns-notice" role="status">Learning is temporarily unavailable. Your preferences and saved skills are kept.</p>}
      {(["personal", "organization"] as const).map(kind => {
        const preference = data[kind]
        return <div className="ns-record" key={kind}><div className="ns-record-copy">
          <label className="check-label"><Checkbox
            checked={preference.enabled}
            disabled={!preference.can_manage || mutation.busy || resource.loading}
            onCheckedChange={value => void mutation.run(
              () => updateSkillLearning({ path: { scope: kind }, body: { enabled: value === true, revision: preference.revision } }),
              resource.refresh,
            )}
          />{kind === "personal" ? "Learn personal skills" : "Learn shared organization skills"}</label>
          <p>{kind === "personal" ? "Learn from your private web chats. Lessons remain personal." : "Learn from administrators’ shared web chats. Private chats and Slack channels are excluded."}</p>
          <small>{preference.learned} learned · {preference.pending} pending{preference.last_status ? ` · Last review: ${preference.last_status}${preference.last_status === "completed" ? ` (${preference.last_saved_count} saved)` : ""}` : ""}</small>
          {!preference.can_manage && <small>{kind === "organization" ? "An administrator can change this setting." : "Sign in with an individual account to enable personal learning."}</small>}
        </div></div>
      })}
    </>}</LoadState>
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
  </section>
}

function ProductSkillsPage() {
  const [archived, setArchived] = useState(false), [search, setSearch] = useState(""), [scope, setScope] = useState("all")
  const [pages, setPages] = useState(1), [revision, setRevision] = useState(0)
  const [state, setState] = useState<{ archived: boolean; data?: ProductSkillLibrary; loading: boolean; error: string }>({ archived, loading: true, error: "" })
  const [selected, setSelected] = useState<ProductSkillSummary | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setState(previous => ({ archived, data: previous.archived === archived ? previous.data : undefined, loading: true, error: "" }))
    void (async () => {
      try {
        let offset = 0, result: ProductSkillLibrary | undefined
        const rows = new Map<string, ProductSkillSummary>()
        for (let page = 0; page < pages; page++) {
          const { data: next } = await listProductSkills({ query: { archived, limit: 100, offset }, signal: controller.signal })
          if (controller.signal.aborted) return
          if (next.source !== "canonical") throw new Error("Your saved skills could not be loaded. Refresh to try again.")
          for (const skill of next.skills) rows.set(skill.id, skill)
          result = { ...next, skills: [...rows.values()] }
          if (!next.has_more || next.next_offset === null || next.next_offset <= offset) break
          offset = next.next_offset
        }
        if (!controller.signal.aborted) setState({ archived, data: result, loading: false, error: "" })
      } catch (reason) { if (!controller.signal.aborted) { setState({ archived, loading: false, error: errorText(reason) }); setSelected(null) } }
    })()
    return () => controller.abort()
  }, [archived, pages, revision])
  const resource: Resource<ProductSkillLibrary> = {
    data: state.archived === archived ? state.data : undefined, loading: state.archived !== archived || state.loading,
    error: state.archived === archived ? state.error : "", refresh: () => setRevision(value => value + 1),
  }
  return <LoadState resource={resource}>{data => {
    if (data.capabilities?.read !== true) return <div className="ns-empty" role="status"><h2>Skills unavailable</h2><p>{data.note || "Your skills could not be loaded."}</p><Button variant="outline" onClick={resource.refresh}>Retry</Button></div>
    const rows = data.skills.filter(row => contains(search, row.name, row.description, row.reference) && (scope === "all" || row.scope === scope))
    return <><SkillLearningControls /><p className="ns-help">Type <kbd>/</kbd> in a chat to choose a skill.</p>
      <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource}
        filter={<Choice label="Skill scope" value={scope} onChange={setScope} options={[{ value: "all", label: "All scopes" }, { value: "personal", label: "Personal" }, { value: "organization", label: "Organization" }]} />} />
      <label className="check-label"><Checkbox checked={archived} onCheckedChange={value => { setArchived(value === true); setPages(1); setSelected(null) }} />Include archived skills</label>
      {rows.length ? <ProductSkillRows skills={rows} onView={setSelected} /> : <Empty filtered={Boolean(search) || scope !== "all"} noun="skills" onClear={() => { setSearch(""); setScope("all") }} />}
      {data.has_more && <><p className="ns-muted">More saved skills are available. Search filters the loaded records.</p><Button variant="outline" disabled={resource.loading} onClick={() => setPages(value => value + 1)}>Load more skills</Button></>}
      {selected && <ProductSkillDialog skill={selected} onClose={() => setSelected(null)} />}
    </>
  }}</LoadState>
}

const productProviders: Record<string, string> = { github: "GitHub", gitlab: "GitLab", slack: "Slack", linear: "Linear", notion: "Notion" }
const providerSetupLinks: Record<string, string> = {
  linear: "https://linear.app/settings/api/applications/new",
  slack: "https://api.slack.com/apps",
  notion: "https://www.notion.so/profile/integrations",
}
const providerDescriptions: Record<string, string> = {
  linear: "Find issues and keep your team's work up to date.",
  slack: "Connect your workspace's Slack app and shared search access.",
  github: "Work on the repositories you choose on GitHub.",
  gitlab: "Work on selected projects in your GitLab instance.",
  notion: "Search and update pages shared with Moyai.",
}
export function productRedirect(value: string, origin: string): string {
  if (typeof value !== "string" || !value) throw new Error("The connection service did not return a destination.")
  const url = new URL(value, origin)
  if (url.username || url.password || /[\\\u0000-\u0020\u007f]/.test(value) || (url.protocol !== "https:" && url.origin !== origin)) throw new Error("The connection service returned an invalid destination.")
  return url.href
}
export function ProductConnectionRows({ connections, admin, onManage, onConnect, busy = false }: {
  connections: OrganizationConnection[]; admin: boolean; busy?: boolean
  onManage: (connection: OrganizationConnection) => void; onConnect?: (connection: OrganizationConnection) => void
}) {
  return <div className="ns-records">{connections.map(connection => <article className="ns-record" key={connection.id}><Link2 className="ns-record-icon" aria-hidden="true" />
    <div className="ns-record-copy"><div className="ns-record-title"><h2>{productProviders[connection.id] || connection.id}</h2><span className="ns-badge">{connection.connected ? connection.enabled ? "Connected" : "Paused" : "Not connected"}</span><span className="ns-badge">Organization</span></div>
      <p>{connection.label || providerDescriptions[connection.id] || "No account connected"}</p>
      {connection.connected ? <><small>{connection.identity || "No provider identity"} · {connection.read_only ? "Read-only policy" : "Read and write policy"}</small>
        <small>{connection.check_status === "healthy" ? `Last checked ${dateTime(connection.checked_at)}` : connection.check_status === "needs_attention" ? "Connection needs attention" : "Not checked"}</small></>
        : <small>{!admin ? "Ask a workspace administrator to connect this service." : connection.id === "gitlab" ? "Select the projects Moyai can use." : connection.oauth_configured ? "Review and approve access on the provider's website." : "One-time app setup required."}</small>}
    </div><div className="ns-row-actions">
      {admin && !connection.connected && onConnect && <Button size="sm" variant="outline" disabled={busy} onClick={() => onConnect(connection)}>Connect {productProviders[connection.id] || connection.id}<ArrowRight aria-hidden="true" /></Button>}
      <Button size="sm" variant={admin && !connection.connected ? "ghost" : "outline"} disabled={busy} onClick={() => onManage(connection)}>{admin ? "Manage" : "View access"}<span className="visually-hidden"> for {productProviders[connection.id] || connection.id}</span></Button>
    </div>
  </article>)}</div>
}
function ProductConnectionsPage({ user, onStartPrivateChat }: { user: SettingsUser; onStartPrivateChat: () => void }) {
  const { automations } = useWorkspaceFeatures()
  const resource = useResource("/product/connections", signal => listOrganizationConnections({ signal }).then(({ data }) => data))
  const mutation = useMutation()
  const [search, setSearch] = useState(""), [filter, setFilter] = useState("all")
  const [selected, setSelected] = useState<{ connection: OrganizationConnection; mode: "manage" | "connect" | "repositories" } | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const open = (connection: OrganizationConnection) => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setSelected({ connection, mode: "manage" }) }
  const connect = (connection: OrganizationConnection) => {
    if (user.role !== "admin") return
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!connection.oauth_configured || connection.id === "gitlab" || (connection.id === "github" && !connection.app_registered)) {
      setSelected({ connection, mode: "connect" })
      return
    }
    let destination: string | undefined
    void mutation.run(async () => {
      const { data } = connection.id === "github"
        ? await startGitHubConnection()
        : await startOrganizationConnectionOAuth({ path: { provider: connection.id } })
      if ("url" in data) destination = productRedirect(data.url, location.origin)
    }, () => { if (destination) window.location.assign(destination); else resource.refresh() })
  }
  const authorizationResult = new URLSearchParams(location.search).get("connection")
  return <>
    <PersonalConnections userId={user.id} individual={user.individual !== false}>
      <ProductPersonalSlack key={user.id} embedded onStartPrivateChat={onStartPrivateChat} individual={user.individual !== false} />
    </PersonalConnections>
    <section aria-label="Organization connections">
    <h2>Organization connections</h2>
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
    {authorizationResult === "cancelled" && <p className="ns-notice" role="status">Connection cancelled. You can try Connect again whenever you're ready.</p>}
    {authorizationResult === "success" && <p className="ns-notice" role="status">Authorization completed. Your current connections are shown below.</p>}
    <LoadState resource={resource}>{data => {
      const rows = data.filter(row => contains(search, row.id, row.label, row.identity) && (filter === "all" || row.id === filter))
      return <><p className="ns-help">Connect a service, approve Moyai's access, and return here. These shared accounts are available to your workspace and are not included in your personal Dot’s automatic checks.</p>
        <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource} filter={<Choice label="Connected service" value={filter} onChange={setFilter} options={[{ value: "all", label: "All services" }, ...Object.entries(productProviders).map(([value, label]) => ({ value, label }))]} />} />
        {rows.length ? <ProductConnectionRows connections={rows} admin={user.role === "admin"} busy={mutation.busy} onManage={open} onConnect={connect} /> : <Empty filtered={Boolean(search) || filter !== "all"} noun="organization connections" onClear={() => { setSearch(""); setFilter("all") }} />}
        {selected && <ProductConnectionDialog connection={selected.connection} mode={selected.mode} admin={user.role === "admin"} opener={opener}
          onMode={mode => setSelected(current => current ? { ...current, mode } : null)} onClose={() => setSelected(null)}
          onUpdated={() => { resource.refresh(); setSelected(null) }} />}
      </>
    }}</LoadState>
    </section>
    <section className="ns-mcp-connections" aria-label="LiteLLM gateways">
      <h2>LiteLLM gateways</h2>
      <p className="ns-help">Connect your personal key for Skills Hub and MCP tools in private chats. Model access is managed by your workspace.</p>
      <ConnectionsPage user={user} initialKind="litellm" allowedKinds={["litellm"]} dotAttention={automations} />
    </section>
    <section className="ns-mcp-connections" aria-label="MCP connections">
      <h2>MCP connections</h2>
      <p className="ns-help">Connect a remote MCP server or gateway. Personal connections work in private chats; administrators can share their connections with the workspace.</p>
      <ConnectionsPage user={user} initialKind="mcp" allowedKinds={["mcp"]} dotAttention={automations} />
    </section>
  </>
}
function ProductConnectionDialog({ connection, mode, admin, opener, onMode, onClose, onUpdated }: {
  connection: OrganizationConnection; mode: "manage" | "connect" | "repositories"; admin: boolean
  opener: React.MutableRefObject<HTMLElement | null>; onMode: (mode: "manage" | "connect" | "repositories") => void; onClose: () => void; onUpdated: () => void
}) {
  const mutation = useMutation()
  const [nestedBusy, setNestedBusy] = useState(false)
  const [enabled, setEnabled] = useState(connection.enabled), [readOnly, setReadOnly] = useState(connection.read_only)
  const [disconnect, setDisconnect] = useState(false), [notice, setNotice] = useState("")
  const name = productProviders[connection.id] || connection.id
  return <Dialog open onOpenChange={open => { if (!open && !mutation.busy && !nestedBusy) onClose() }}><DialogContent className="native-settings-dialog"
    onCloseAutoFocus={event => { event.preventDefault(); if (opener.current?.isConnected) opener.current.focus({ preventScroll: true }) }}>
    <DialogHeader><DialogTitle>{name} · {mode === "repositories" ? connection.id === "gitlab" ? "Projects" : "Repositories" : mode === "connect" ? "Connect account" : "Organization access"}</DialogTitle>
      <DialogDescription>{mode === "manage" ? "Manage how your workspace can use this account." : "Connect an account for your workspace."}</DialogDescription></DialogHeader>
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}{notice && <p className="ns-notice" role="status">{notice}</p>}
    {mode === "manage" && <>
      <p>{connection.connected ? `${connection.label} · ${connection.identity}` : "No organization account is connected."}</p>
      {connection.id === "gitlab" && connection.connected && <div><p>{connection.base_url}</p>
        <details><summary>Selected projects ({connection.repositories?.length || 0})</summary><ul className="ns-supporting-files">{connection.repositories?.map(project => <li key={project.id}>{project.full_name} · #{project.id}</li>)}</ul></details>
      </div>}
      {connection.tools.length > 0 && <details><summary>Available actions</summary><ul className="ns-supporting-files">{connection.tools.map((tool, index) => <li key={tool.name || index}>{tool.name && <code>{tool.name} · </code>}{tool.description}</li>)}</ul></details>}
      {admin ? <form onSubmit={event => { event.preventDefault(); void mutation.run(() => updateOrganizationConnectionPolicy({ path: { provider: connection.id }, body: { enabled, read_only: readOnly } }), onUpdated) }}>
        <div className="ns-fields"><label className="check-label"><Checkbox checked={enabled} disabled={mutation.busy} onCheckedChange={value => setEnabled(value === true)} />Available to organization sessions</label>
          <div className="ns-field"><label>Allowed actions<Choice label="Allowed connection actions" value={readOnly ? "read" : "write"} onChange={value => setReadOnly(value === "read")} disabled={mutation.busy} options={[{ value: "read", label: "Read only" }, { value: "write", label: "Read and write" }]} /></label></div>
          <p className="ns-field-hint">Pausing access or changing it to read only blocks new writes. Actions already sent cannot be recalled.</p></div>
        <div className="ns-dialog-actions"><Button type="submit" disabled={mutation.busy}>{mutation.busy ? "Saving…" : "Save access"}</Button></div>
      </form> : <p>{connection.enabled ? "Available to sessions." : "Paused for organization sessions."} Ask an administrator to change this policy.</p>}
      {admin && <div className="ns-row-actions">
        <Button variant="outline" disabled={mutation.busy} onClick={() => onMode("connect")}>{connection.connected ? "Reconnect" : "Connect"} {name}</Button>
        {connection.connected && <Button variant="outline" disabled={mutation.busy} onClick={() => void mutation.run(() => checkOrganizationConnection({ path: { provider: connection.id } }), () => setNotice("The provider confirmed this connection."))}>Check connection</Button>}
        {connection.id === "github" && connection.connected && <Button variant="outline" disabled={mutation.busy} onClick={() => onMode("repositories")}>Choose repositories</Button>}
        {connection.id === "gitlab" && connection.connected && <Button variant="outline" disabled={mutation.busy} onClick={() => onMode("repositories")}>Choose projects</Button>}
        {connection.connected && <Button variant="ghost" disabled={mutation.busy} onClick={() => setDisconnect(true)}>Disconnect…</Button>}
      </div>}
      {disconnect && admin && <div className="ns-empty"><h3>Disconnect {name} for the organization?</h3><p>Future tasks cannot use this account. Actions already sent and provider credentials are not recalled.</p><div className="ns-dialog-actions">
        <Button autoFocus variant="outline" disabled={mutation.busy} onClick={() => setDisconnect(false)}>Cancel</Button>
        <Button variant="destructive" disabled={mutation.busy} onClick={() => void mutation.run(() => disconnectOrganizationConnection({ path: { provider: connection.id } }), onUpdated)}>Disconnect for everyone</Button>
      </div></div>}
    </>}
    {mode === "connect" && admin && (connection.id === "gitlab"
      ? <ProductGitLabSetup key="connect-gitlab" connection={connection} mode="connect" onDone={onUpdated} onBack={() => onMode("manage")} onBusyChange={setNestedBusy} />
      : <ProductConnectionSetup connection={connection} onDone={onUpdated} onBack={() => onMode("manage")} onBusyChange={setNestedBusy} />)}
    {mode === "repositories" && admin && connection.id === "github" && <ProductRepositorySelection onDone={onUpdated} onBack={() => onMode("manage")} onBusyChange={setNestedBusy} />}
    {mode === "repositories" && admin && connection.id === "gitlab" && <ProductGitLabSetup key="projects-gitlab" connection={connection} mode="projects" onDone={onUpdated} onBack={() => onMode("manage")} onBusyChange={setNestedBusy} />}
    <Button variant="outline" disabled={mutation.busy || nestedBusy} onClick={onClose}>Close</Button>
  </DialogContent></Dialog>
}
function ProductConnectionSetup({ connection, onDone, onBack, onBusyChange }: { connection: OrganizationConnection; onDone: () => void; onBack: () => void; onBusyChange: (busy: boolean) => void }) {
  const mutation = useMutation()
  const [token, setToken] = useState(""), [organization, setOrganization] = useState(""), [appId, setAppId] = useState("")
  const file = useRef<HTMLInputElement>(null)
  useEffect(() => { onBusyChange(mutation.busy); return () => onBusyChange(false) }, [mutation.busy, onBusyChange])
  const name = productProviders[connection.id] || connection.id
  const redirect = (start: () => Promise<{ url?: string; connected?: boolean }>) => {
    let result: { url?: string; connected?: boolean }
    return mutation.run(async () => { result = await start() }, () => {
      if (result.connected) onDone()
      else if (result.url) window.location.assign(productRedirect(result.url, location.origin))
    })
  }
  return <div className="ns-fields">
    {connection.id === "github" ? <>
      <p>Choose which repositories Moyai can access on GitHub. GitHub will ask you to approve the installation.</p>
      {connection.app_registered ? <Button disabled={mutation.busy} onClick={() => void redirect(() => startGitHubConnection().then(({ data }) => data))}>Continue with GitHub</Button> : <>
        <form className="ns-fields" onSubmit={event => { event.preventDefault(); void redirect(() => startGitHubConnection({ body: { organization: organization.trim() } }).then(({ data }) => data)) }}>
          <div className="ns-field"><label>GitHub organization<Input required autoFocus maxLength={39} pattern="[A-Za-z0-9][A-Za-z0-9-]{0,38}" placeholder="your-organization" disabled={mutation.busy} value={organization} onChange={event => setOrganization(event.target.value)} /></label>
            <p className="ns-field-hint">An organization owner creates the Moyai app on GitHub, then chooses repositories. No token or key file to copy.</p></div>
          <Button type="submit" disabled={mutation.busy}>Continue with GitHub<ArrowRight aria-hidden="true" /></Button>
        </form>
        <details><summary>Advanced: use an existing GitHub App</summary>
        <form className="ns-fields" onSubmit={event => { event.preventDefault(); let destination: string; void mutation.run(async () => {
          const selected = file.current?.files?.[0]
          if (!selected || selected.size > 20_000) throw new Error("Choose a PEM private key file under 20 KB.")
          const { data: result } = await connectExistingGitHubApp({ body: { app_id: Number(appId), private_key: await selected.text() } })
          if (file.current) file.current.value = ""
          destination = productRedirect(result.url, location.origin)
        }, () => window.location.assign(destination)) }}>
          <div className="ns-field"><label>GitHub App ID<Input type="number" min={1} required disabled={mutation.busy} value={appId} onChange={event => setAppId(event.target.value)} /></label></div>
          <div className="ns-field"><label>PEM private key<Input ref={file} type="file" accept=".pem" required disabled={mutation.busy} /></label><p className="ns-field-hint">Choose the key from GitHub App settings. It is never displayed here or placed in chat.</p></div>
          <Button type="submit" disabled={mutation.busy}>Verify app and continue</Button>
        </form></details>
      </>}
    </> : <>
      {connection.oauth_configured ? <><p>Review and approve Moyai's access on {name}. You'll return here when it's connected.</p>
        <Button disabled={mutation.busy} onClick={() => void redirect(() => startOrganizationConnectionOAuth({ path: { provider: connection.id } }).then(({ data }) => data))}>Continue with {name}<ArrowRight aria-hidden="true" /></Button></>
        : <div className="ns-fields"><h3>Set up {name} for this workspace</h3>
          <p>Your deployment administrator needs to register a Moyai app with {name} and configure its client credentials. This is a one-time setup; afterwards, Connect opens {name}'s approval page.</p>
          {providerSetupLinks[connection.id] && <a className="ns-link" href={providerSetupLinks[connection.id]} target="_blank" rel="noreferrer">Open {name} app settings<ArrowRight aria-hidden="true" /></a>}
        </div>}
      {connection.id === "slack" && <p className="ns-field-hint">To use @Moyai in channels, your administrator must also enable the Slack bot and event delivery, then invite the bot to the channel. A user access token alone does not enable replies.</p>}
      <details><summary>Advanced: connect with an access token</summary>
      <form className="ns-fields" onSubmit={event => { event.preventDefault(); void mutation.run(() => connectOrganizationConnection({ path: { provider: connection.id }, body: { token } }), () => { setToken(""); onDone() }) }}>
        <div className="ns-field"><label>Access token<Input type="password" autoComplete="off" required minLength={1} maxLength={100000} disabled={mutation.busy} value={token} onChange={event => setToken(event.target.value)} /></label><p className="ns-field-hint">The provider validates the token. It is stored encrypted and is never returned to this page.</p></div>
        <Button type="submit" disabled={mutation.busy}>Connect {name} using token</Button>
      </form></details>
    </>}
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
    <Button variant="outline" disabled={mutation.busy} onClick={onBack}>Back to account</Button>
  </div>
}
function ProductRepositorySelection({ onDone, onBack, onBusyChange }: { onDone: () => void; onBack: () => void; onBusyChange: (busy: boolean) => void }) {
  const resource = useResource("/connections/github/repositories", signal => listGitHubRepositories({ signal }).then(({ data }) => data))
  const mutation = useMutation(), initialized = useRef(false)
  const [selected, setSelected] = useState<number[]>([]), [search, setSearch] = useState("")
  useEffect(() => { onBusyChange(mutation.busy); return () => onBusyChange(false) }, [mutation.busy, onBusyChange])
  useEffect(() => { if (resource.data && !initialized.current) { initialized.current = true; setSelected(resource.data.selected_ids) } }, [resource.data])
  return <LoadState resource={resource}>{data => {
    const rows = data.repositories.filter(row => contains(search, row.full_name))
    let installation: string | undefined
    try { installation = productRedirect(data.installation_url, location.origin) } catch {}
    return <form onSubmit={event => { event.preventDefault(); void mutation.run(() => selectGitHubRepositories({ body: { repository_ids: selected } }), onDone) }}>
      <p>Choose which repositories Moyai can access.</p>
      <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource} />
      <div className="ns-fields">{rows.map(repo => <label className="check-label" key={repo.id}><Checkbox checked={selected.includes(repo.id)} disabled={mutation.busy} onCheckedChange={checked => setSelected(previous => checked ? [...new Set([...previous, repo.id])] : previous.filter(id => id !== repo.id))} />{repo.full_name}</label>)}</div>
      {installation && <p className="ns-muted"><a className="ns-link" href={installation} target="_blank" rel="noreferrer">Manage the GitHub App’s repository access</a>, then refresh this list.</p>}
      {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
      <div className="ns-dialog-actions"><Button type="button" variant="outline" disabled={mutation.busy} onClick={onBack}>Back</Button><Button type="submit" disabled={mutation.busy || !selected.length}>Save repositories</Button></div>
    </form>
  }}</LoadState>
}
function ProductPersonalSlack({ individual, onStartPrivateChat, embedded = false }: { individual: boolean; onStartPrivateChat: () => void; embedded?: boolean }) {
  const [accessVersion, setAccessVersion] = useState(0)
  const resource = useResource(`/connections/slack/personal:${individual}:${accessVersion}`, signal => getPersonalSlack({ signal }).then(({ data }) => data))
  const mutation = useMutation(), [disconnect, setDisconnect] = useState(false)
  const [checked, setChecked] = useState(false)
  const { automations } = useWorkspaceFeatures()
  const [proactive, setProactive] = useState(true)
  const proactiveId = useId()
  useEffect(() => {
    const clear = () => { setDisconnect(false); setChecked(false); setAccessVersion(value => value + 1) }
    window.addEventListener("moyai:access-changed", clear)
    window.addEventListener("moyai:signed-out", clear)
    return () => {
      window.removeEventListener("moyai:access-changed", clear)
      window.removeEventListener("moyai:signed-out", clear)
    }
  }, [])
  useEffect(() => {
    if (resource.loading || resource.data?.attention?.status !== "pending" || mutation.busy) return
    const timer = window.setTimeout(resource.refresh, 2000)
    return () => window.clearTimeout(timer)
  }, [resource.data, resource.loading, resource.refresh, mutation.busy])
  return <LoadState resource={resource}>{data => {
    const healthy = data.connected && data.health === "healthy"
    const canStart = data.available && individual
    const attentionAvailable = automations && data.attention?.reason !== "automation_unavailable" && data.attention?.reason !== "provider_disabled"
    const connect = () => {
      let url: string
      void mutation.run(async () => {
        url = (await startPersonalSlackOAuth({
          body: {
            use_proactively: data.connected ? data.use_proactively : proactive && attentionAvailable,
            ...(data.attention?.consent_revision != null ? { consent_revision: data.attention.consent_revision } : {}),
          },
        })).data.url
      }, () => window.location.assign(productRedirect(url, location.origin)))
    }
    return <section className="ns-personal-slack" aria-label="Your Slack connection">
      <div className="ns-connection-card">
        <div className="ns-connection-heading">
          <span className="ns-provider-icon"><Slack size={24} aria-hidden="true" /></span>
          <div className="ns-connection-identity"><h2>{data.connected ? data.label || "Your Slack account" : "Connect Slack"}</h2>
            <span className={`ns-connection-status ${healthy ? "is-connected" : ""}`}><span aria-hidden="true" />{data.connected ? healthy ? "Connected" : "Needs attention" : "Not connected"}</span>
          </div>
        </div>
        <p className="ns-help">Available in your private chats.{automations && " With “Use proactively” enabled, your Dot also checks your Slack account for useful updates using read-only tools."}</p>
        {automations && data.connected && data.connection_id && data.attention && <ConnectionAttention connection={{
          id: data.connection_id, revision: data.revision, shared: false, attention: data.attention,
        }} onUpdated={resource.refresh} />}
        {automations && !data.connected && data.available && <div className="ns-google-attention">
          <label htmlFor={proactiveId}><Switch id={proactiveId} checked={proactive && attentionAvailable}
            disabled={mutation.busy || !data.oauth_configured || !attentionAvailable}
            onCheckedChange={setProactive} />Use proactively</label>
          <p className="ns-help">{attentionAvailable ? "Dot checks periodically and messages you when useful. You can turn this off at any time." : "Background attention is unavailable for this account."}</p>
        </div>}
        {data.connected && !healthy && <p className="ns-notice" role="status">Reconnect to restore access. Moyai will not switch to a workspace account if this connection fails.</p>}
        {!data.connected && data.effective_source === "organization" && <p className="ns-help">Your chats currently use the workspace Slack connection.</p>}
        {!data.available && <p className="ns-notice" role="status">Sign in with your individual work account to connect Slack.</p>}
        {data.available && !data.oauth_configured && <p className="ns-notice" role="status">Ask a workspace administrator to enable Slack sign-in.</p>}
        <div className="ns-row-actions">
          {healthy && canStart && <Button disabled={mutation.busy} onClick={onStartPrivateChat}>Start private chat<ArrowRight aria-hidden="true" /></Button>}
          <Button variant={healthy ? "outline" : "default"} disabled={mutation.busy || !data.available || !data.oauth_configured} aria-label={embedded ? `${data.connected ? "Reconnect" : "Connect"} personal Slack` : undefined} onClick={connect}>{data.connected ? "Reconnect Slack" : "Connect Slack"}</Button>
          {!healthy && canStart && <Button variant="outline" disabled={mutation.busy} onClick={onStartPrivateChat}>Start private chat</Button>}
        </div>
        {data.connected && <div className="ns-connection-footer">
          <div className="ns-row-actions"><Button variant="ghost" disabled={mutation.busy || resource.loading} onClick={() => {
            setChecked(false)
            void mutation.run(() => checkPersonalSlack(), () => { setChecked(true); resource.refresh() })
          }}><RefreshCw aria-hidden="true" />Check connection</Button>{checked && !resource.loading && <span className="ns-muted" role="status">Checked</span>}</div>
          <Button variant="ghost" disabled={mutation.busy} onClick={() => setDisconnect(true)}>Disconnect…</Button>
        </div>}
        {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
      </div>
      {disconnect && <Confirm title="Disconnect personal Slack?" description="Future chats can use the workspace Slack connection, if available. Your existing private chats stay private." label="Disconnect personal Slack"
        onConfirm={async () => { await disconnectPersonalSlack(); setChecked(false); resource.refresh() }} onClose={() => setDisconnect(false)} />}
    </section>
  }}</LoadState>
}

function GeneralPage({ individual, onPreferences }: { individual: boolean; onPreferences: (preferences: GeneralPreferences) => void }) {
  const resource = useResource("/settings/general", signal => getSettingsGeneral({ signal }).then(({ data }) => data))
  return <LoadState resource={resource}>{data => <GeneralForm initial={data} individual={individual} onPreferences={onPreferences} />}</LoadState>
}

function GeneralForm({ initial, individual, onPreferences }: { initial: GeneralPreferences; individual: boolean; onPreferences: (preferences: GeneralPreferences) => void }) {
  const [preferences, setPreferences] = useState(initial)
  const [savedInstructions, setSavedInstructions] = useState(initial)
  const [instructions, setInstructions] = useState(initial.personal_instructions)
  const [instructionStatus, setInstructionStatus] = useState("")
  const instructionsId = useId()
  const mutation = useMutation()
  const custom = preferences.connection_ids !== null
  const accounts = useResource(custom ? "/connections" : null, loadConnections)
  const save = (patch: Partial<GeneralPreferences>) => {
    setInstructionStatus("")
    let updated: GeneralPreferences
    void mutation.run(async () => { updated = (await updateSettingsGeneral({ body: patch })).data }, () => {
      setPreferences(updated); onPreferences(updated)
      if (patch.personal_instructions !== undefined) {
        setSavedInstructions(updated); setInstructions(updated.personal_instructions)
        setInstructionStatus(updated.personal_instructions ? "Personal instructions saved." : "Personal instructions cleared.")
      }
    })
  }
  const saveInstructions = (text: string) => save({
    personal_instructions: text, personal_instructions_revision: savedInstructions.personal_instructions_revision,
  })
  const reloadInstructions = () => {
    let updated: GeneralPreferences
    void mutation.run(async () => { updated = (await getSettingsGeneral()).data }, () => {
      setPreferences(updated); onPreferences(updated); setSavedInstructions(updated)
      setInstructions(updated.personal_instructions); setInstructionStatus("Saved instructions loaded.")
    })
  }
  return <>
    <div className="ns-records">
      <div className="ns-record"><div className="ns-record-copy"><h2>Message delivery</h2><p>When you send a message while Moyai is working.</p></div>
        <div className="ns-row-actions"><Choice label="Message delivery" value={preferences.delivery_mode} disabled={mutation.busy} onChange={value => save({ delivery_mode: value as GeneralPreferences["delivery_mode"] })}
          options={[{ value: "when_idle", label: "Queue next" }, { value: "asap", label: "Send now" }]} /></div>
      </div>
      <div className="ns-record"><div className="ns-record-copy"><h2>Connections</h2><p>Use the defaults for each chat, or choose connections for your messages.</p></div>
        <div className="ns-row-actions"><Choice label="Connection preference" value={custom ? "custom" : "default"} disabled={mutation.busy} onChange={value => save({ connection_ids: value === "custom" ? [] : null })}
          options={[{ value: "default", label: "Use chat defaults" }, { value: "custom", label: "Choose connections" }]} /></div>
      </div>
      {custom && <LoadState resource={accounts}>{rows => {
        const available = rows.filter(row => row.enabled)
        return available.length ? available.map(row => <label className="ns-record" key={row.id}>
          <div className="ns-record-copy"><span className="ns-record-title">{row.name}<span className="ns-badge">{row.shared ? "Shared" : "Personal"}</span></span><p>{row.read_only ? "Read only" : "Can make changes"}</p></div>
          <Checkbox aria-label={row.name} checked={preferences.connection_ids?.includes(row.id) ?? false} disabled={mutation.busy || (!preferences.connection_ids?.includes(row.id) && (preferences.connection_ids?.length ?? 0) >= 30)}
            onCheckedChange={checked => save({ connection_ids: checked ? [...(preferences.connection_ids ?? []), row.id] : preferences.connection_ids?.filter(id => id !== row.id) ?? [] })} />
        </label>) : <p className="ns-muted">No connections available.</p>
      }}</LoadState>}
    </div>
    <p className="ns-help ns-footer-help">Only connections available to the chat are used. Personal connections are limited to private chats. <a className="ns-link" href="#settings/connections">Manage connections</a></p>
    <section className="ns-personal-instructions" aria-labelledby={`${instructionsId}-heading`}>
      <h2 id={`${instructionsId}-heading`}><label htmlFor={instructionsId}>Personal instructions</label></h2>
      {individual ? <>
        <p id={`${instructionsId}-help`}>Tell Moyai how you prefer responses, such as writing style or detail level. Saved instructions apply to your direct private chats, including new chats. Shared chats, Slack, schedules, and delegated tasks do not use them.</p>
        <Textarea id={instructionsId} value={instructions} maxLength={4000} rows={5} disabled={mutation.busy}
          aria-describedby={`${instructionsId}-help ${instructionsId}-limit`} placeholder="For example: Keep answers concise and use metric units."
          onChange={event => { setInstructions(event.target.value); setInstructionStatus("") }} />
        <p className="ns-field-hint" id={`${instructionsId}-limit`}>{instructions.length.toLocaleString()} / 4,000 characters. These preferences do not grant permissions or replace required approvals.</p>
        <div className="ns-row-actions">
          <Button disabled={mutation.busy || instructions === savedInstructions.personal_instructions} onClick={() => saveInstructions(instructions)}>Save instructions</Button>
          <Button variant="outline" disabled={mutation.busy || (!instructions && !savedInstructions.personal_instructions)} onClick={() => saveInstructions("")}>Clear instructions</Button>
          {mutation.error && <Button variant="ghost" disabled={mutation.busy} onClick={reloadInstructions}>Reload saved instructions</Button>}
        </div>
        {instructionStatus && <p className="ns-muted" role="status">{instructionStatus}</p>}
      </> : <p>Sign in with your individual work account to save personal instructions.</p>}
    </section>
    {mutation.busy && <p className="ns-muted" role="status">Saving…</p>}
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
  </>
}

export function connectionCheckError(error: unknown): string {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return "You no longer have access to check this connection. Refresh the connections list."
  if (error instanceof ApiError && error.status === 404) return "This connection is no longer available. Refresh the connections list."
  return "Could not check this MCP connection. Verify the server URL and bearer token, then try again."
}

function ConnectionCheckDialog({ connection, onClose }: { connection: Connection; onClose: () => void }) {
  const returnFocus = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  const resource = useResource(`/connections/${connection.id}/check:${connection.revision}`, async signal => {
    try { return (await checkConnection({ path: { connection_id: connection.id }, signal })).data }
    catch (error) {
      if (!signal.aborted && error instanceof ApiError && error.status === 403) window.dispatchEvent(new Event("moyai:access-changed"))
      throw new Error(connectionCheckError(error))
    }
  })
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current?.focus() }}>
    <DialogHeader><DialogTitle>Check {connection.name}</DialogTitle><DialogDescription>Preview the tools available under this connection’s policy. Checking does not run any tools.</DialogDescription></DialogHeader>
    {resource.loading ? <p className="ns-muted" role="status">Checking connection…</p>
      : resource.error ? <p className="ns-error" role="alert">{resource.error}</p>
        : resource.data && <div className="ns-tool-preview">
          <p role="status">{count(resource.data.tool_count)} {resource.data.tool_count === 1 ? "tool" : "tools"} available</p>
          {resource.data.tools.length ? <ul className="ns-supporting-files" tabIndex={0} aria-label="Available MCP tools">{resource.data.tools.map(tool => <li key={tool.name}><code>{tool.name}</code>{tool.description && <p>{tool.description}</p>}</li>)}</ul>
            : <p className="ns-help">No tools are available under this connection’s policy. Review the server’s tools, read-only setting and allowed tools.</p>}
        </div>}
    <div className="ns-dialog-actions"><Button variant="outline" onClick={onClose}>Close</Button><Button disabled={resource.loading} onClick={resource.refresh}>{resource.error ? "Try again" : "Check again"}</Button></div>
  </DialogContent></Dialog>
}

function ConnectionsPage({ user, initialKind = "github", allowedKinds, dotAttention = false }: { user: SettingsUser; initialKind?: ConnectionInputWritable["kind"]; allowedKinds?: readonly ConnectionInputWritable["kind"][]; dotAttention?: boolean }) {
  const [accessVersion, setAccessVersion] = useState(0)
  const resource = useResource(`/connections:${user.id}:${user.role}:${user.individual}:${accessVersion}`, loadConnections)
  const [search, setSearch] = useState(""), [filter, setFilter] = useState("all")
  const [editor, setEditor] = useState<Connection | "new" | null>(null), [disable, setDisable] = useState<Connection | null>(null)
  const [checking, setChecking] = useState<Connection | null>(null)
  const mutation = useMutation()
  const defaults = useResource(`/gateway-defaults:${user.id}`, useCallback(async (signal: AbortSignal) => (await getGatewayDefaults({ signal })).data, []))
  useEffect(() => {
    if (resource.loading || !resource.data?.some(row => row.attention?.status === "pending")) return
    const timer = window.setTimeout(resource.refresh, 2000)
    return () => window.clearTimeout(timer)
  }, [resource.data, resource.loading, resource.refresh])
  useEffect(() => {
    setEditor(null); setDisable(null); setChecking(null)
    const clearAccess = () => { setEditor(null); setDisable(null); setChecking(null); setAccessVersion(value => value + 1) }
    window.addEventListener("moyai:access-changed", clearAccess)
    return () => window.removeEventListener("moyai:access-changed", clearAccess)
  }, [user.id, user.role, user.individual])
  const services = connectionServices.filter(service => !allowedKinds || allowedKinds.includes(service.value))
  const mcpOnly = services.length === 1 && services[0].value === "mcp"
  const gatewayOnly = services.length === 1 && services[0].value === "litellm"
  const gatewayDefaultsLoading = defaults.loading && services.some(service => service.value === "litellm")
  const canManage = (row: Connection) => user.individual !== false && row.owner_id === user.id && (!row.shared || user.role === "admin")
  const connectionBody = (row: Connection) => connectionInput({ name: row.name, kind: row.kind, credential: "", url: row.policy.gateway?.url ?? row.policy.mcp?.url ?? "", shared: row.shared, read_only: row.read_only, enabled: row.enabled, gateway_skills: row.policy.gateway?.skills ?? true, gateway_mcp: row.policy.gateway?.mcp ?? true }, row.policy, row)
  return <LoadState resource={resource}>{data => {
    const rows = data.filter(row => !row.policy.oauth && (!allowedKinds || services.some(service => service.value === row.kind)) && contains(search, row.name, row.kind, row.policy.mcp?.url, row.policy.gateway?.url) && (filter === "all" || row.kind === filter))
    return <><p className="ns-muted">Choose default connections in <a className="ns-link" href="#settings/general">General preferences</a>.</p>
      {user.individual === false && <p className="ns-help">Sign in with your individual work account to add or edit connections.</p>}
      <Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource} filter={!mcpOnly && !gatewayOnly && <Choice label="Service" value={filter} onChange={setFilter} options={[{ value: "all", label: "All services" }, ...services]} />}
        action={<Button disabled={user.individual === false || gatewayDefaultsLoading} aria-busy={gatewayDefaultsLoading} onClick={() => setEditor("new")}><Plus />{gatewayOnly ? "Connect LiteLLM Gateway" : mcpOnly ? "Add MCP connection" : "Add connection"}</Button>} />
      {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
      {rows.length ? <div className="ns-records">{rows.map(row => <article className="ns-record" key={row.id}><Link2 className="ns-record-icon" aria-hidden="true" />
        <div className="ns-record-copy"><div className="ns-record-title"><h2>{row.name}</h2><span className="ns-badge">{row.shared ? "Shared" : "Personal"}</span></div>
          <p>{services.find(service => service.value === row.kind)?.label ?? row.kind} · {row.enabled ? row.read_only ? "Read only" : row.policy?.require_approval === false ? "Can make changes" : "Changes require approval" : "Disabled"}</p>
          {row.kind === "mcp" && row.policy.mcp && <p className="ns-connection-url"><code>{row.policy.mcp.url}</code></p>}
          {row.kind === "litellm" && row.policy.gateway && <>
            <p className="ns-connection-url"><code>{row.policy.gateway.url}</code></p>
            <dl className="ns-gateway-capabilities">{(["skills", "mcp"] as const).map(capability => {
              const result = row.policy.gateway_discovery?.[capability]
              const status = !row.enabled || !row.policy.gateway?.[capability] ? "disabled" : result?.status
              const hint = status === "unauthorized" ? "Ask your gateway administrator to grant your personal key access."
                : status === "unavailable" ? "Check the gateway URL and that this capability is enabled on the gateway."
                  : status === "error" ? "Discovery failed. Try Refresh capabilities again." : ""
              return <div key={capability}><dt>{capability === "skills" ? "Skills Hub" : "MCP tools"}</dt>
                <dd>{status === "disabled" ? "Disabled" : status === "ready" ? `${count(result?.count)} available` : status === "unauthorized" ? "Key needs access" : status === "unavailable" ? "Unavailable" : status === "error" ? "Needs attention" : "Not checked"}
                  {hint && <p className="ns-help">{hint}</p>}</dd></div>
            })}</dl>
            <p className="ns-help">MCP tools load through tool search. Select a skill with / in chat to use it.</p>
          </>}
          {dotAttention && canManage(row) && <ConnectionAttention connection={row} onUpdated={resource.refresh} />}
          <small>{row.owner_id === user.id ? row.shared && user.role !== "admin" ? "Administrator access is required to edit this shared connection." : "Your connection" : "Managed by another workspace member"}</small></div>
        <div className="ns-row-actions">
          {row.kind === "mcp" && row.enabled && user.individual !== false && <Button variant="outline" size="sm" onClick={() => setChecking(row)}>Check connection<span className="visually-hidden"> {row.name}</span></Button>}
          {row.kind === "litellm" && row.enabled && canManage(row) && <Button variant="outline" size="sm" disabled={mutation.busy} onClick={() => void mutation.run(() => updateConnection({ path: { connection_id: row.id }, body: connectionBody(row) }), resource.refresh)}>{mutation.busy ? "Discovering…" : "Refresh capabilities"}<span className="visually-hidden"> {row.name}</span></Button>}
          {canManage(row) && <><Button variant="outline" size="sm" onClick={() => setEditor(row)}>Edit<span className="visually-hidden"> {row.name}</span></Button>{row.enabled && <Button variant="ghost" size="sm" onClick={() => setDisable(row)}>Disable<span className="visually-hidden"> {row.name}</span></Button>}</>}
        </div>
      </article>)}</div> : <Empty filtered={Boolean(search) || filter !== "all"} noun={mcpOnly ? "MCP connections" : "connections"} onClear={() => { setSearch(""); setFilter("all") }} />}
      {editor && (editor === "new" || data.some(row => row.id === editor.id && canManage(row))) && <Editor title={editor === "new" ? gatewayOnly ? "Connect LiteLLM Gateway" : mcpOnly ? "Add MCP connection" : "Add connection" : "Edit connection"} description="Connect your own accounts. LiteLLM connects personal MCP tools and Skills Hub; model access stays managed by your workspace." initial={editor === "new" ? { name: "", kind: initialKind, url: defaults.data?.url ?? "", credential: "", clear_credential: false, shared: false, read_only: true, enabled: true, gateway_skills: true, gateway_mcp: true, use_proactively: dotAttention } : { name: editor.name, kind: editor.kind, url: editor.policy.gateway?.url ?? editor.policy.mcp?.url ?? "", credential: "", clear_credential: false, shared: editor.shared, read_only: editor.read_only, enabled: editor.enabled, gateway_skills: editor.policy.gateway?.skills ?? true, gateway_mcp: editor.policy.gateway?.mcp ?? true, use_proactively: editor.policy.use_proactively ?? false }} fields={values => [
        { name: "name", label: "Account name", required: true, maxLength: 150 }, { name: "kind", label: "Service", type: "select", options: services, disabled: editor !== "new" },
        ...(values.kind === "mcp" ? [{ name: "url", label: "Server URL", type: "url" as const, required: true, hint: "For example, https://gateway.example.com/mcp. Use a Streamable HTTP endpoint; OAuth and local stdio servers are not supported." }] : []),
        ...(values.kind === "litellm" ? [
          { name: "url", label: "Gateway URL", type: "url" as const, required: true, hint: "For example, https://gateway.example.com or https://gateway.example.com/v1." },
          { name: "gateway_skills", label: "Connect Skills Hub", type: "checkbox" as const, hint: "Skills appear in the / picker. Instructions load when you invoke a skill." },
          { name: "gateway_mcp", label: "Connect MCP Gateway", type: "checkbox" as const, hint: "The agent searches for relevant tools before their definitions are loaded." },
        ] : []),
        {
          name: "credential", label: values.kind === "litellm" ? editor === "new" ? "Personal LiteLLM key" : "Replacement personal key" : values.kind === "mcp" ? editor === "new" ? "Bearer token (optional)" : "Replacement bearer token" : editor === "new" ? "Access token" : "Replacement token",
          type: "password", required: editor === "new" && values.kind !== "mcp", disabled: values.kind === "mcp" && values.clear_credential === true,
          hint: values.kind === "litellm"
            ? `Use a personal LiteLLM key that belongs to you and is authorized for the Skills Hub and MCP tools you want to use. This connection does not inherit the deployment’s inference key.${editor !== "new" ? " Leave blank to keep the saved key. Enter a replacement key when changing the gateway URL." : ""}`
            : values.kind === "mcp" ? editor === "new" ? "Leave blank for a server that does not require authentication." : "Leave blank to keep the saved token. To change the URL, enter a replacement or clear the saved token." : editor !== "new" ? "Leave blank to keep the current token." : values.kind === "slack" ? "Use a Slack user token, not a bot token." : values.kind === "notion" ? "Use a Notion OAuth access token, not an integration token." : "Token permissions determine which resources this account can reach.",
        },
        ...(values.kind === "mcp" && editor !== "new" ? [{ name: "clear_credential", label: "Clear saved token", type: "checkbox" as const, hint: "Remove the saved bearer token and connect without authentication.", disabled: Boolean(values.credential) }] : []),
        { name: "read_only", label: "Read only", type: "checkbox", hint: values.kind === "litellm" ? "Read-only MCP tools and skill browsing. Turn off to allow changes and skill uploads, subject to approval." : values.kind === "mcp" ? "Only tools the server marks read-only are available. These annotations describe the server’s behavior; connect only to servers you trust." : undefined }, { name: "enabled", label: "Enable this connection", type: "checkbox" },
        ...(dotAttention && values.shared !== true && (values.kind !== "litellm" || values.gateway_mcp !== false) ? [{
          name: "use_proactively", label: "Use proactively", type: "checkbox" as const,
          hint: "Let your Dot check this account automatically using its read-only tools and message you when useful. Chat permissions stay as configured above.",
        }] : []),
        ...(user.role === "admin" && values.kind !== "litellm" ? [{ name: "shared", label: "Share with workspace members", type: "checkbox" as const }] : []),
      ]} onSave={async values => { await (editor === "new" ? createConnection({ body: connectionInput(values, { require_approval: true }) }) : updateConnection({ path: { connection_id: editor.id }, body: connectionInput(values, editor.policy, editor) })); resource.refresh() }} onClose={() => setEditor(null)} />}
      {checking && data.some(row => row.id === checking.id && row.revision === checking.revision && row.enabled) && <ConnectionCheckDialog key={`${checking.id}:${checking.revision}`} connection={checking} onClose={() => setChecking(null)} />}
      {disable && data.some(row => row.id === disable.id && canManage(row)) && <Confirm title={`Disable ${disable.name}?`} description="New work cannot use this connection until you enable it again. The saved credential is kept." label="Disable connection" onConfirm={async () => { await updateConnection({ path: { connection_id: disable.id }, body: { ...connectionBody(disable), enabled: false } }); resource.refresh() }} onClose={() => setDisable(null)} />}
    </>
  }}</LoadState>
}

function UsersPage({ user }: { user: SettingsUser }) {
  const resource = useResource("/settings/users", loadUsers)
  const [search, setSearch] = useState(""), [filter, setFilter] = useState("all")
  const [editor, setEditor] = useState<Account | "new" | null>(null), [remove, setRemove] = useState<Account | null>(null)
  return <LoadState resource={resource}>{data => {
    const product = data.product
    // In a product directory only people with a username and password are edited here.
    const managed = (row: Account | "new") => !product || row === "new" || row.id.startsWith("account:")
    const rows = data.users.filter(row => contains(search, row.username, row.display_name, row.email) && (filter === "all" || (filter === "disabled" ? !row.enabled : row.role === filter)))
    return <><CapabilityNote {...data} />{product && <p className="ns-help">Members join through your workspace sign-in.</p>}<Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource}
      filter={<Choice label="User role or access" value={filter} onChange={setFilter} options={[{ value: "all", label: "All members" }, { value: "admin", label: "Administrators" }, { value: "member", label: "Members" }, ...product ? [] : [{ value: "disabled", label: "Disabled" }]]} />}
      action={data.capabilities?.create && <Button onClick={() => setEditor("new")}><Plus />Add user</Button>} />
      {rows.length ? <RecordTable label="Workspace users" headings={["User", "Role", "Access", "Actions"]}>{rows.map(row => <TableRow key={row.id}>
        <TableCell><strong>{row.display_name || row.username}{row.id === user.id ? " (you)" : ""}</strong><small>{row.email || row.username}</small></TableCell><TableCell>{row.role === "admin" ? "Administrator" : "Member"}</TableCell><TableCell>{!managed(row) ? "Organization sign-in" : <span className={`ns-badge ${row.enabled ? "ns-success" : ""}`}>{row.enabled ? "Enabled" : "Disabled"}</span>}</TableCell>
        <TableCell><div className="ns-row-actions">{!managed(row) && data.capabilities?.roles && Number.isSafeInteger(row.revision) ? <Button size="sm" variant="outline" onClick={() => setEditor(row)}>Edit role<span className="visually-hidden"> for {row.email || row.username}</span></Button> : managed(row) && data.capabilities?.update && <Button size="sm" variant="outline" onClick={() => setEditor(row)}>Edit<span className="visually-hidden"> {row.username}</span></Button>}
          {data.capabilities?.delete && managed(row) && row.enabled && row.id !== user.id && <Button size="sm" variant="ghost" onClick={() => setRemove(row)}>Disable<span className="visually-hidden"> {row.username}</span></Button>}</div></TableCell>
      </TableRow>)}</RecordTable> : <Empty filtered={Boolean(search) || filter !== "all"} noun="users" onClear={() => { setSearch(""); setFilter("all") }} />}
      {data.capabilities?.roles && editor && !managed(editor) && editor !== "new" && <Editor title="Edit workspace role" description={`Change the role for ${editor.email || editor.display_name || editor.username}. Organization sign-in continues to manage this account. At least one administrator must remain.`}
        initial={{ role: editor.role }} fields={[{ name: "role", label: "Role", type: "select", options: [{ value: "member", label: "Member" }, { value: "admin", label: "Administrator" }] }]}
        onSave={async values => {
          if (values.role === editor.role) return
          await updateProductUserRole({ body: { email: editor.email ?? "", user_id: editor.email ? undefined : editor.id, role: values.role === "admin" ? "admin" : "member", revision: editor.revision ?? 0 } })
          resource.refresh(); window.dispatchEvent(new Event("moyai:access-changed"))
        }} onClose={() => setEditor(null)} />}
      {editor && managed(editor) && <Editor title={editor === "new" ? "Add user" : "Edit user"} description={editor === "new" ? "Share new credentials through an approved channel." : "Saving changes revokes existing sign-ins and stops this user’s pending or running work. Saved history is retained."} initial={editor === "new" ? { username: "", display_name: "", password: "", role: "member", enabled: true } : { username: editor.username, display_name: editor.display_name, password: "", role: editor.role, enabled: editor.enabled }} fields={[
        { name: "username", label: "Username", required: true, disabled: editor !== "new", maxLength: 200, pattern: "[A-Za-z0-9][A-Za-z0-9_.@+\\-]*" }, { name: "display_name", label: "Display name", required: true, maxLength: 200 },
        { name: "password", label: editor === "new" ? "Password" : "New password", type: "password", required: editor === "new", minLength: 12, maxLength: 4096, hint: editor === "new" ? "Use at least 12 characters and a unique password." : "Leave blank to keep the existing password; replacements need at least 12 characters." },
        { name: "role", label: "Role", type: "select", options: [{ value: "member", label: "Member" }, { value: "admin", label: "Administrator" }], disabled: editor !== "new" && editor.id === user.id },
        { name: "enabled", label: "Enable workspace access", type: "checkbox", disabled: editor !== "new" && editor.id === user.id },
      ]} onSave={async values => {
        const role = values.role === "admin" ? "admin" as const : "member" as const
        if (editor === "new") await createSettingsUser({ body: { username: String(values.username), display_name: String(values.display_name), password: String(values.password), role, enabled: values.enabled === true } })
        else {
          const body: UserEditWritable = {}
          if (values.display_name !== editor.display_name) body.display_name = String(values.display_name)
          if (values.role !== editor.role) body.role = role
          if (values.enabled !== editor.enabled) body.enabled = values.enabled === true
          if (values.password) body.password = String(values.password)
          if (!Object.keys(body).length) return
          await updateSettingsUser({ path: { identity: editor.id }, body })
        }
        resource.refresh()
      }} onClose={() => setEditor(null)} />}
      {remove && <Confirm title={`Disable ${remove.display_name || remove.username}?`} description="This revokes workspace access and existing sign-ins, and stops this user’s pending or running work. Saved history is retained." label="Disable user" onConfirm={async () => { await deleteSettingsUser({ path: { identity: remove.id } }); resource.refresh() }} onClose={() => setRemove(null)} />}
    </>
  }}</LoadState>
}

function AutomationEditor({ user, onClose, refresh }: { user: SettingsUser; onClose: () => void; refresh: () => void }) {
  const sessions = useResource("/sessions", loadSessions)
  const models = useResource("/me", signal => getMe({ signal }).then(({ data }) => data))
  const connections = useResource("/connections", loadConnections)
  if (sessions.error || models.error || connections.error || !sessions.data || !models.data || !connections.data) return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className="native-settings-dialog"><DialogHeader><DialogTitle>New automation</DialogTitle><DialogDescription>Choose an active session and a model available to your account.</DialogDescription></DialogHeader>
    {sessions.error || models.error || connections.error ? <><p className="ns-error" role="alert">{sessions.error || models.error || connections.error}</p><Button variant="outline" onClick={() => { sessions.refresh(); models.refresh(); connections.refresh() }}>Try again</Button></> : <p role="status">Loading sessions and models…</p>}
  </DialogContent></Dialog>
  const eligible = sessions.data.filter(row => row.owner_id === user.id && !row.archived && !row.deleted && row.surface === "web" && row.visibility === "private")
  if (!eligible.length || !models.data.models.length) return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className="native-settings-dialog"><DialogHeader><DialogTitle>New automation</DialogTitle><DialogDescription>{!eligible.length ? "Create an active web session you own before scheduling work." : "No models are available to this account. Ask an administrator to configure model access."}</DialogDescription></DialogHeader><Button variant="outline" onClick={onClose}>Close</Button></DialogContent></Dialog>
  const availableConnections = connections.data.filter(row => row.enabled)
  const modelOptions = models.data.models.map(value => ({ value, label: value }))
  return <Editor title="New automation" description="Recurring work runs in the selected session using the chosen model and accounts. Review the prompt and interval before saving." submitLabel="Create automation"
    initial={{ name: "", prompt: "", session_id: eligible[0].id, model: modelOptions.some(row => row.value === models.data?.default_model) ? models.data.default_model : modelOptions[0].value, interval_minutes: 1440 }} fields={values => [
      { name: "name", label: "Name", required: true, maxLength: 150 }, { name: "prompt", label: "Instructions", type: "textarea", required: true, maxLength: 100000 },
      { name: "session_id", label: "Session", type: "select", options: eligible.map(row => ({ value: row.id, label: row.title })) },
      { name: "model", label: "Model", type: "select", options: modelOptions }, { name: "interval_minutes", label: "Repeat every (minutes)", type: "number", required: true, min: 5, max: 525600 },
      ...availableConnections.filter(row => eligible.find(session => session.id === values.session_id)?.visibility === "private" || row.shared).map(row => ({ name: `connection:${row.id}`, label: `Use ${row.name}${row.read_only ? " (read only)" : ""}`, type: "checkbox" as const })),
    ]} onSave={async values => {
      const selected = eligible.find(row => row.id === values.session_id)
      const selectedConnections = availableConnections.filter(row => values[`connection:${row.id}`] === true && (selected?.visibility === "private" || row.shared)).map(row => row.id)
      await createSettingsAutomation({ body: { name: String(values.name), prompt: String(values.prompt), session_id: String(values.session_id), model: String(values.model), interval_minutes: Number(values.interval_minutes), connections: selectedConnections } }); refresh()
    }} onClose={onClose} />
}

function AutomationLogs({ automation, onClose }: { automation: SettingsAutomation; onClose: () => void }) {
  const resource = useResource(`/settings/automations/${encodeURIComponent(automation.id)}/logs`, signal => listSettingsAutomationLogs({ path: { identity: automation.id }, signal }).then(({ data }) => data))
  const returnFocus = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent className="native-settings-dialog" onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current?.focus() }}>
    <DialogHeader><DialogTitle>{automation.name}: run history</DialogTitle><DialogDescription>Recorded admissions and their status. Open the session to review a turn’s output.</DialogDescription></DialogHeader>
    <LoadState resource={resource}>{data => data.logs.length ? <RecordTable label="Automation run history" headings={["Created", "Status", "Turn"]}>{data.logs.map(row => <TableRow key={row.id}><TableCell>{dateTime(row.created_at)}</TableCell><TableCell>{row.status}</TableCell><TableCell>{row.turn_id ? <a className="ns-link" href={`#${automation.session_id}`}>{row.turn_id}</a> : "No turn admitted"}</TableCell></TableRow>)}</RecordTable> : <p className="ns-muted">No recorded runs yet.</p>}</LoadState>
    <Button variant="outline" disabled={resource.loading} onClick={resource.refresh}><RefreshCw />Refresh history</Button>
  </DialogContent></Dialog>
}

function AutomationsPage({ user }: { user: SettingsUser }) {
  const resource = useResource("/settings/automations", signal => listSettingsAutomations({ signal }).then(({ data }) => data))
  const [search, setSearch] = useState(""), [filter, setFilter] = useState("all")
  const [create, setCreate] = useState(false), [remove, setRemove] = useState<SettingsAutomation | null>(null), [logs, setLogs] = useState<SettingsAutomation | null>(null)
  const mutation = useMutation()
  return <LoadState resource={resource}>{data => {
    const rows = data.automations.filter(row => contains(search, row.name, row.prompt) && (filter === "all" || (filter === "paused" ? row.paused : !row.paused)))
    return <><CapabilityNote {...data} /><Toolbar search={search} setSearch={setSearch} count={rows.length} resource={resource}
      filter={<Choice label="Automation state" value={filter} onChange={setFilter} options={[{ value: "all", label: "All automations" }, { value: "active", label: "Not paused" }, { value: "paused", label: "Paused" }]} />}
      action={data.capabilities?.create && <Button onClick={() => setCreate(true)}><Plus />New automation</Button>} />
      {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
      {rows.length ? <div className="ns-records">{rows.map(row => <article key={row.id} className="ns-record"><CalendarClock className="ns-record-icon" aria-hidden="true" /><div className="ns-record-copy"><div className="ns-record-title"><h2>{row.name}</h2><span className="ns-badge">{row.paused ? "Paused" : row.state}</span></div>
        <p>Every {count(row.interval_minutes)} minutes · {row.model}</p><details><summary>View instructions</summary><pre>{row.prompt}</pre></details><a className="ns-link" href={`#${row.session_id}`}>Open session</a></div>
        <div className="ns-row-actions"><Button variant="outline" size="sm" onClick={() => setLogs(row)}>Run history<span className="visually-hidden"> for {row.name}</span></Button>
          {data.capabilities?.update && <Button variant="outline" size="sm" disabled={mutation.busy} onClick={() => void mutation.run(() => updateSettingsAutomation({ path: { identity: row.id }, body: { paused: !row.paused } }), resource.refresh)}>{row.paused ? "Resume" : "Pause"}<span className="visually-hidden"> {row.name}</span></Button>}
          {data.capabilities?.delete && <Button variant="ghost" size="icon-sm" aria-label={`Delete ${row.name}`} disabled={mutation.busy} onClick={() => setRemove(row)}><Trash2 /></Button>}</div>
      </article>)}</div> : <Empty filtered={Boolean(search) || filter !== "all"} noun="automations" onClear={() => { setSearch(""); setFilter("all") }} />}
      {create && <AutomationEditor user={user} refresh={resource.refresh} onClose={() => setCreate(false)} />}
      {logs && <AutomationLogs automation={logs} onClose={() => setLogs(null)} />}
      {remove && <Confirm title={`Delete ${remove.name}?`} description="Future scheduled admissions stop. Work already admitted to a session and its history are kept." label="Delete automation" onConfirm={async () => { await deleteSettingsAutomation({ path: { identity: remove.id } }); resource.refresh() }} onClose={() => setRemove(null)} />}
    </>
  }}</LoadState>
}

function SignInPage() {
  const resource = useResource("/auth/identities", signal => listLinkedSignIns({ signal }).then(({ data }) => data))
  const mutation = useMutation()
  const result = new URLSearchParams(location.search).get("signin")
  return <>
    <p className="ns-muted">Linked sign-in methods open the same conversations, credentials, roles and usage history.</p>
    {result === "linked" && <p role="status">Sign-in method linked to your existing account.</p>}
    {(result === "failed" || result === "link_required" || result === "cancelled") && <p className="ns-notice" role="alert">Linking was not completed. Keep your original sign-in open and retry from a recent session. Existing account conflicts need administrator review.</p>}
    {mutation.error && <p className="ns-notice" role="alert">{mutation.error}</p>}
    <LoadState resource={resource}>{data => <>
      {data.can_link ? <p>{data.email && <>Signed in as <strong>{data.email}</strong>. </>}To link a method, use a session started in the last five minutes.</p>
        : <p>Sign in with your existing organization account to link another method. A workspace password cannot link personal accounts.</p>}
      <RecordTable label="Linked sign-in methods" headings={["Provider", "Status", "Action"]}>
        {data.providers.map(item => <TableRow key={item.provider}>
          <TableCell>{({ google: "Google", okta: "Okta", entra: "Microsoft" }[item.provider])}</TableCell>
          <TableCell>{item.linked ? "Linked" : item.enabled ? "Not linked" : "Not configured"}</TableCell>
          <TableCell>{item.enabled && !item.linked && <Button variant="outline" disabled={!data.can_link || mutation.busy} onClick={() => void mutation.run(async () => {
            const start = ({ google: startGoogleSignIn, okta: startOktaSignIn, entra: startEntraSignIn }[item.provider])
            const { data: next } = await start({ body: { link: true, return_to: "/#settings/sign-in" } })
            const url = new URL(next.url, location.origin)
            if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid sign-in destination.")
            location.assign(url.href)
          }, () => {})}>Link {({ google: "Google", okta: "Okta", entra: "Microsoft" }[item.provider])}</Button>}</TableCell>
        </TableRow>)}
      </RecordTable>
    </>}</LoadState>
  </>
}

const featureRows = [
  { feature: "bots", label: "Bots", description: "Let people create, share, and chat with bots." },
  { feature: "automations", label: "Automations and schedules", description: "Let people automate work and run it on a schedule." },
] as const

function WorkspaceFeatureSettings({ onFeatures }: Pick<SettingsPageProps, "onFeatures">) {
  const features = useWorkspaceFeatures()
  const mutation = useMutation()
  const [notice, setNotice] = useState("")
  return <section className="ns-workspace-features" aria-labelledby="workspace-features-title">
    <h2 id="workspace-features-title">Workspace features</h2>
    <p className="ns-field-hint">Changes apply to everyone. Turning a feature back on restores access to existing bots or automations.</p>
    {featureRows.map(({ feature, label, description }) => <div className="ns-feature-row" key={feature}>
      <div><label htmlFor={`feature-${feature}`}>{label}</label><p id={`hint-${feature}`} className="ns-field-hint">{description}</p></div>
      <Switch id={`feature-${feature}`} aria-describedby={`hint-${feature}`} checked={features[feature]} disabled={mutation.busy}
        onCheckedChange={enabled => {
          setNotice("")
          void mutation.run(async () => {
            const { data } = await updateWorkspaceFeature({ body: { feature, enabled } })
            onFeatures(data)
          }, () => setNotice(`${label} ${enabled ? "enabled" : "disabled"} for everyone.`))
        }} />
    </div>)}
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
    {notice && <p className="ns-field-hint" role="status">{notice}</p>}
  </section>
}

function WorkspaceAdminPage() {
  const resource = useResource("/settings/admin/billing", signal => getWorkspaceBillingPolicy({ signal }).then(({ data }) => data))
  const mutation = useMutation()
  const [draft, setDraft] = useState<BillingPolicyEdit["mode"] | null>(null)
  const [saved, setSaved] = useState(false)
  return <LoadState resource={resource}>{policy => <section className="ns-billing-settings">
    <div className="ns-section-heading"><h2>Spend attribution and tool access</h2></div>
    <div className="ns-billing-payer"><label htmlFor="workspace-payer">Shared chat ownership</label>
      <Choice id="workspace-payer" label="Shared chat ownership" value={draft ?? (policy.includes_tool_access ? policy.mode : null) ?? ""}
        options={[{ value: "session_creator", label: "Session creator owned" }, { value: "message_sender", label: "User specific" }]}
        disabled={mutation.busy || resource.loading} onChange={value => {
          if (value === "message_sender" || value === "session_creator") { setDraft(value); setSaved(false) }
        }} />
      <p className="ns-field-hint"><strong>Session creator owned.</strong> The creator pays for every message. Contributors use the creator’s eligible tools, and the creator reviews tool approvals.</p>
      <p className="ns-field-hint"><strong>User specific.</strong> Each sender pays for their messages and uses their own eligible tools. Any contributor with access to the requested tool on the same connection can approve it.</p>
      <p className="ns-field-hint">Applies to new messages. Tool ownership applies to shared web chats. The spend setting also applies to bots, where the bot creator is the session creator.</p>
      {!policy.includes_tool_access && <p className="ns-field-hint">Current billing uses {policy.mode === "session_creator" ? "the session creator" : policy.mode === "message_sender" ? "the message sender" : "the message sender for chats and the creator for bots"}. Select an ownership mode to apply it to tools.</p>}
    </div>
    <div className="ns-actions"><Button disabled={!draft || (draft === policy.mode && policy.includes_tool_access) || mutation.busy || resource.loading} onClick={() => {
      if (!draft) return
      void mutation.run(async () => {
        try { await updateWorkspaceBillingPolicy({ body: { mode: draft, revision: policy.revision, include_tool_access: true } }) }
        catch (error) { if (error instanceof ApiError && error.status === 409) resource.refresh(); throw error }
      }, () => { setDraft(null); setSaved(true); resource.refresh() })
    }}>Save changes</Button></div>
    {mutation.error && <p className="ns-error" role="alert">{mutation.error}</p>}
    {saved && <p className="ns-notice" role="status">Shared chat ownership saved.</p>}
  </section>}</LoadState>
}

function OverviewPage({ user, navigate, productMode }: { user: SettingsUser; navigate: (page: string) => void; productMode: "standalone" | "existing" }) {
  const features = useWorkspaceFeatures()
  // Native-store totals do not describe canonical product data. Navigation
  // remains available without publishing false zero counts during cutover.
  const resource = useResource(productMode === "existing" ? null : "/settings/overview", signal => getSettingsOverview({ signal }).then(({ data }) => data))
  return <>
    {resource.error && <p className="ns-notice" role="alert">Overview counts could not be loaded. {resource.error} <Button variant="ghost" onClick={resource.refresh}>Try again</Button></p>}
    {resource.loading && <p className="ns-muted" role="status">Loading overview counts…</p>}
    <div className="ns-overview-grid">{groups.filter(group => group !== "Administration" || user.role === "admin").map(group => <section key={group} className="ns-overview-group"><div className="ns-section-heading"><h2>{group}</h2>{group === "Administration" && <span className="ns-badge">Admin</span>}</div>
      <div>{destinations.filter(item => item.group === group && (item.id !== "automations" || features.automations) && (!item.productOnly || productMode === "existing")).map(item => <SettingsLink key={item.id} page={item.id} navigate={navigate} className="ns-overview-link"><item.Icon size={20} aria-hidden="true" /><span><strong>{item.title}</strong><span>{item.description}</span></span>
        {resource.data?.counts[item.id] !== undefined && <small>{count(resource.data.counts[item.id])}</small>}<ChevronRight size={18} aria-hidden="true" /></SettingsLink>)}</div>
    </section>)}</div>
  </>
}

function SettingsLink({ page, navigate, children, ...props }: { page: string; navigate: (page: string) => void; children: React.ReactNode } & Omit<React.ComponentProps<"a">, "href" | "onClick">) {
  return <a {...props} href={`#settings/${page}`} onClick={event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    event.preventDefault(); navigate(page)
  }}>{children}</a>
}

export function SettingsPage({ user, page, productMode = "standalone", onNavigate, onBack, onStartPrivateChat, sidebarCollapsed, onToggleSidebar, onPreferences, onFeatures }: SettingsPageProps) {
  const current = !page || page === "settings" ? "overview" : page === "spend" ? "usage" : page
  const features = useWorkspaceFeatures()
  const destination = destinations.find(item => item.id === current)
  const [navOpen, setNavOpen] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const title = current === "overview" ? "Settings" : destination?.title ?? "Page not found"
  const reportPage = user.role === "admin" && (current === "performance" || current === "usage")
  useEffect(() => {
    setNavOpen(false); heading.current?.focus(); content.current?.scrollTo({ top: 0 })
    const previous = document.title
    document.title = `${title} · Moyai`
    return () => { document.title = previous }
  }, [current, title])
  const navigate = (value: string) => { setNavOpen(false); onNavigate(value) }
  const navLink = (value: string, label: string, icon: React.ReactNode) => <SettingsLink page={value} navigate={navigate} aria-current={current === value ? "page" : undefined}>{icon}<span>{label}</span></SettingsLink>
  return <div className={`native-settings ${sidebarCollapsed ? "ns-sidebar-collapsed" : ""}`}>
    <a className="ns-skip" href="#native-settings-content" onClick={event => { event.preventDefault(); heading.current?.focus() }}>Skip to settings content</a>
    <aside className="ns-rail">
      <div className="ns-brand-row"><MoyaiBrand onClick={event => { if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); onBack() } }} /><SidebarToggle collapsed={sidebarCollapsed} onToggle={onToggleSidebar} /><Button className="ns-nav-toggle" size="icon" variant="ghost" aria-label="Toggle settings navigation" aria-expanded={navOpen} aria-controls="native-settings-navigation" onClick={() => setNavOpen(value => !value)}><Menu /></Button></div>
      <Button className="ns-back" variant="ghost" onClick={onBack}><ArrowLeft size={16} />Back to workspace</Button>
      <nav id="native-settings-navigation" className={navOpen ? "ns-navigation open" : "ns-navigation"} aria-label="Settings">
        <p className="ns-nav-title">Settings</p>{navLink("overview", "Overview", <LayoutGrid size={17} aria-hidden="true" />)}
        {groups.filter(group => group !== "Administration" || user.role === "admin").map(group => <section className="ns-nav-group" key={group}><h2>{group}</h2>{destinations.filter(item => item.group === group && (item.id !== "automations" || features.automations) && (!item.productOnly || productMode === "existing")).map(item => <React.Fragment key={item.id}>{navLink(item.id, item.title, <item.Icon size={17} aria-hidden="true" />)}</React.Fragment>)}</section>)}
      </nav><div className="ns-account"><span>{user.name}</span><small>{user.role === "admin" ? "Administrator" : "Workspace member"}</small></div>
    </aside>
    <div className="ns-main"><div className="ns-breadcrumb" aria-label="Breadcrumb"><SettingsLink page="overview" navigate={navigate}>Settings</SettingsLink>{current !== "overview" && <><ChevronRight size={14} aria-hidden="true" /><span>{title}</span></>}<AppearanceToggle /></div>
      <div className="ns-content" id="native-settings-content" ref={content}>{!reportPage && <header className="ns-page-heading"><h1 ref={heading} tabIndex={-1}>{title}</h1>{destination?.description && current !== "general" && <p>{destination.description}</p>}</header>}
        <div key={`${user.id}:${current}`}>
          {destination?.productOnly && productMode !== "existing" ? <div className="ns-empty"><h2>Existing product accounts required</h2><p>This page is available when Moyai uses the existing product account service.</p></div>
            : destination?.admin && user.role !== "admin" ? <div className="ns-empty" role="alert"><Shield size={24} /><h2>Administrator access required</h2><p>This page is available to workspace administrators.</p><Button variant="outline" onClick={() => navigate("overview")}>Back to overview</Button></div>
            : current === "overview" ? <OverviewPage user={user} navigate={navigate} productMode={productMode} />
              : current === "sign-in" ? <SignInPage />
              : current === "general" ? <GeneralPage key={`${user.id}:${user.individual !== false}:${csrfToken()}`} individual={user.individual !== false} onPreferences={onPreferences} />
              : current === "responsibilities" ? <ResponsibilitiesPage key={`${user.id}:${csrfToken()}`} userId={user.id} />
              : current === "skills" ? productMode === "existing" ? <ProductSkillsPage /> : <SkillsPage user={user} />
                : current === "automations" && !features.automations ? <p role="status">Automations and schedules are disabled for this workspace.</p>
                : current === "automations" ? productMode === "existing" ? <ProductAutomationsPage userId={user.id} /> : <AutomationsPage user={user} />
                  : current === "memory" ? productMode === "existing" ? <ProductMemoryPage /> : <MemoryPage />
                    : current === "connections" ? productMode === "existing" ? <ProductConnectionsPage user={user} onStartPrivateChat={onStartPrivateChat} /> : <ConnectionsPage user={user} />
                      : current === "personal-slack" ? <ProductPersonalSlack key={user.id} onStartPrivateChat={onStartPrivateChat} individual={user.individual !== false} />
                      : current === "secrets" ? productMode === "existing" ? <ProductSecretsPage user={user} /> : <SecretsPage user={user} />
                        : current === "admin" ? <><WorkspaceFeatureSettings onFeatures={onFeatures} /><WorkspaceAdminPage /></>
                        : current === "users" ? <UsersPage user={user} />
                          : current === "performance" || current === "usage" ? <AnalyticsPage kind={current} productMode={productMode} headingRef={heading} />
                            : <div className="ns-empty"><p>This settings page does not exist.</p><Button variant="outline" onClick={() => navigate("overview")}>Back to overview<ArrowRight /></Button></div>}
        </div>
      </div>
    </div>
  </div>
}
