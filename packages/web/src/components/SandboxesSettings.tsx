import React from "react"
import { Box, GitBranch, Play, Plus, RefreshCw, Shield, Trash2 } from "lucide-react"
import type { SandboxPlugin, SandboxPool, SandboxPoolsConfig, SandboxPoolsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ApiError, api } from "../v2-api"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"

function privilegeLabel(plugin: SandboxPlugin): string {
  if (plugin.security.runAsRoot) return "Root"
  if (plugin.security.allowSudo) return "Sudo"
  return "Non-root"
}

function cleanupLabel(plugin: SandboxPlugin): string {
  return plugin.lifecycle.cleanupMode === "after_turn" ? "Cleanup after turn" : "Idle timeout"
}

type BlueprintView = SandboxPoolsView["blueprints"][number]
type SettingsEditor = { pool: SandboxPool | null } | { blueprint: BlueprintView } | { remove: SandboxPool }

export function SandboxesSettings() {
  const [sandboxes, setSandboxes] = React.useState<SandboxPlugin[]>([])
  const [settings, setSettings] = React.useState<SandboxPoolsView>()
  const [editor, setEditor] = React.useState<{ target: SettingsEditor; settings: SandboxPoolsView }>()
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const [installOpen, setInstallOpen] = React.useState(false)
  const [createOpen, setCreateOpen] = React.useState(false)

  const refresh = React.useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const [{ sandboxes: list }, pools] = await Promise.all([api.listSandboxes(), api.getSandboxPools()])
      setSandboxes(list)
      setSettings(pools)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => { void refresh() }, [refresh])

  async function syncPlugin(plugin: SandboxPlugin) {
    setBusyId(plugin.id); setError(""); setNotice("")
    try {
      const { sandbox } = await api.syncGitSandbox(plugin.id)
      setSandboxes(prev => prev.map(p => (p.id === sandbox.id ? sandbox : p)))
      setSettings(await api.getSandboxPools())
      setNotice(`Synced ${sandbox.name} (${sandbox.commitSha?.slice(0, 7) ?? "latest"}).`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function testPlugin(plugin: { id: string; name: string }) {
    setBusyId(plugin.id); setError(""); setNotice("")
    try {
      const result = await api.testSandbox(plugin.id)
      setNotice(`Test passed for ${plugin.name}: sandbox ${result.sandboxId} ready in ${result.durationMs} ms.`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function removePlugin(plugin: SandboxPlugin) {
    setBusyId(plugin.id); setError(""); setNotice("")
    try {
      await api.deleteSandbox(plugin.id)
      setSandboxes(prev => prev.filter(p => p.id !== plugin.id))
      setSettings(await api.getSandboxPools())
      setNotice(`Deleted sandbox plugin "${plugin.name}".`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const builtins = sandboxes.filter(p => p.source === "builtin")
  const custom = sandboxes.filter(p => p.source !== "builtin")
  const blueprints = new Map(settings?.blueprints.map(blueprint => [blueprint.id, blueprint]))
  const catalogBlueprints = settings?.blueprints.filter(blueprint => !sandboxes.some(plugin => plugin.id === blueprint.id)) ?? []

  function openEditor(next: SettingsEditor) {
    if (!settings) return
    setSaveError("")
    setEditor({ target: next, settings })
  }

  async function saveSettings(next: SandboxPoolsConfig) {
    if (!editor) return
    setSaving(true)
    setSaveError("")
    setNotice("")
    try {
      setSettings(await api.updateSandboxPools({ ...next, revision: editor.settings.revision }))
      setEditor(undefined)
      setNotice("Sandbox settings saved.")
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setEditor(undefined)
        await refresh()
        setNotice("Sandbox settings changed while you were editing. Reopen the editor to apply your changes.")
      } else {
        setSaveError(errorMessage(err))
      }
    } finally {
      setSaving(false)
    }
  }

  function blueprintRow(blueprint: BlueprintView, plugin?: SandboxPlugin) {
    const pool = settings?.pools.find(pool => pool.id === settings.blueprintOverrides[blueprint.id]?.poolId)
    return <SandboxRow key={blueprint.id} blueprint={blueprint} plugin={plugin} pool={pool}
      busy={busyId === blueprint.id} onConfigure={() => openEditor({ blueprint })}
      onSync={plugin?.repoUrl ? () => void syncPlugin(plugin) : undefined}
      onTest={() => void testPlugin(blueprint)}
      onDelete={plugin?.source === "custom" ? () => void removePlugin(plugin) : undefined} />
  }

  return <section className="settings-section">
    <PanelHeader title="Sandbox plugins" description="Maintained sandbox templates and custom Git-repo plugins assignable per bot.">
      <Button variant="outline" onClick={() => setCreateOpen(true)}><Plus />New from template</Button>
      <Button onClick={() => setInstallOpen(true)}><GitBranch />Install from Git</Button>
    </PanelHeader>

    {error && <ErrorNotice>{error}</ErrorNotice>}
    {notice && <p className="settings-note" role="status">{notice}</p>}

    {loading ? <p className="management-muted" role="status">Loading sandbox settings…</p> : settings && <>
      <PanelHeader title="Sandbox pools" description="A blueprint defines what image runs. Its assigned pool defines which nodes run it. Multiple blueprints can share a pool.">
        <Button variant="outline" onClick={() => openEditor({ pool: null })}><Plus />Add pool</Button>
      </PanelHeader>
      {settings.pools.length === 0 ? <EmptyState icon={Box} title="No sandbox pools yet"
        description="Add an existing node pool to assign blueprints to it." /> : <div className="settings-list">
        {settings.pools.map(pool => <article className="management-row" key={pool.id}>
          <div className="management-row-copy">
            <strong>{pool.name}</strong>{" "}<code className="settings-tag">{pool.id}</code>
            <p>Node pool: <code>{pool.nodePool}</code>{pool.runtimeClassName && <> · Runtime class: <code>{pool.runtimeClassName}</code></>}</p>
          </div>
          <div className="management-actions">
            <Button variant="outline" size="sm" onClick={() => openEditor({ pool })}>Edit</Button>
            <Button variant="ghost" size="sm" onClick={() => openEditor({ remove: pool })}><Trash2 size={14} />Delete</Button>
          </div>
        </article>)}
      </div>}

      <h3 className="settings-subhead">Built-in blueprints ({catalogBlueprints.length})</h3>
      <div className="settings-list">{catalogBlueprints.map(blueprint => blueprintRow(blueprint))}</div>
      <h3 className="settings-subhead">Maintained templates ({builtins.length})</h3>
      <div className="settings-list">
        {builtins.map(plugin => {
          const blueprint = blueprints.get(plugin.id)
          return blueprint && blueprintRow(blueprint, plugin)
        })}
      </div>

      <h3 className="settings-subhead" style={{ marginTop: 24 }}>Custom plugins ({custom.length})</h3>
      {custom.length === 0 ? (
        <EmptyState icon={Box} title="No custom sandbox plugins yet"
          description="Install a Git repository containing sandbox.yaml or create a custom plugin from a maintained template." />
      ) : (
        <div className="settings-list">
          {custom.map(plugin => {
            const blueprint = blueprints.get(plugin.id)
            return blueprint && blueprintRow(blueprint, plugin)
          })}
        </div>
      )}
    </>}

    <InstallGitSandboxDialog open={installOpen} onClose={() => setInstallOpen(false)}
      onInstalled={sandbox => {
        void refresh()
        setNotice(`Installed "${sandbox.name}" from ${sandbox.repoUrl} (${sandbox.commitSha?.slice(0, 7) ?? "HEAD"}).`)
      }} />

    <CreateSandboxDialog open={createOpen} templates={builtins} onClose={() => setCreateOpen(false)}
      onCreated={sandbox => {
        void refresh()
        setNotice(`Created sandbox plugin "${sandbox.name}".`)
      }} />
    {editor && <SandboxSettingsDialog editor={editor.target} settings={editor.settings} busy={saving} error={saveError}
      onClose={() => { if (!saving) setEditor(undefined) }} onSave={next => void saveSettings(next)} />}
  </section>
}

function SandboxRow({ blueprint, plugin, pool, busy, onConfigure, onSync, onTest, onDelete }: {
  blueprint: BlueprintView
  plugin?: SandboxPlugin
  pool?: SandboxPool
  busy: boolean
  onConfigure: () => void
  onSync?: () => void
  onTest: () => void
  onDelete?: () => void
}) {
  return <article className="management-row">
    <div className="management-row-copy">
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <strong>{blueprint.name}</strong>
        <code className="settings-tag">{blueprint.id}</code>
        <span className="settings-tag">{!plugin || plugin.source === "builtin" ? "Built-in" : plugin.repoUrl ? "Git plugin" : "Custom"}</span>
        {plugin && <><span className="settings-tag"><Shield size={12} style={{ display: "inline", marginRight: 4 }} />{privilegeLabel(plugin)}</span>
          <span className="settings-tag">{cleanupLabel(plugin)}</span></>}
        {(pool?.runtimeClassName ?? plugin?.placement.runtimeClassName) &&
          <span className="settings-tag">{pool?.runtimeClassName ?? plugin?.placement.runtimeClassName}</span>}
      </div>
      {plugin?.description && <p>{plugin.description}</p>}
      <p className="management-muted" style={{ fontSize: 12 }}>
        Image: <code>{blueprint.imageRef}</code> · Pool: {pool?.name ?? "No assignment"}
        {!pool && blueprint.nodePool && <> (uses <code>{blueprint.nodePool}</code>)</>}
        {plugin && <>{" · "}CPU {plugin.resources.cpuLimit} / RAM {plugin.resources.memoryLimit}</>}
        {plugin?.repoUrl && <>{" · "}Repo: <code>{plugin.repoUrl}</code>{plugin.commitSha ? ` @ ${plugin.commitSha.slice(0, 7)}` : ""}</>}
      </p>
    </div>
    <div className="management-actions">
      <Button variant="outline" size="sm" disabled={busy} onClick={onConfigure}>Configure</Button>
      {onSync && <Button variant="outline" size="sm" disabled={busy} onClick={onSync}><RefreshCw size={14} />Sync</Button>}
      <Button variant="outline" size="sm" disabled={busy} onClick={onTest}><Play size={14} />Test</Button>
      {onDelete && <Button variant="ghost" size="sm" disabled={busy} onClick={onDelete}><Trash2 size={14} />Delete</Button>}
    </div>
  </article>
}

function SandboxSettingsDialog({ editor, settings, busy, error, onClose, onSave }: {
  editor: SettingsEditor
  settings: SandboxPoolsView
  busy: boolean
  error: string
  onClose: () => void
  onSave: (next: SandboxPoolsConfig) => void
}) {
  const pool = "pool" in editor ? editor.pool : undefined
  const blueprint = "blueprint" in editor ? editor.blueprint : undefined
  const removed = "remove" in editor ? editor.remove : undefined
  const override = blueprint && settings.blueprintOverrides[blueprint.id]
  const [id, setId] = React.useState(pool?.id ?? "")
  const [name, setName] = React.useState(pool?.name ?? "")
  const [nodePool, setNodePool] = React.useState(pool?.nodePool ?? "")
  const [runtimeClassName, setRuntimeClassName] = React.useState(pool?.runtimeClassName ?? "")
  const [imageRef, setImageRef] = React.useState(override?.imageRef ?? "")
  const [poolId, setPoolId] = React.useState(override?.poolId ?? "")
  const [validationError, setValidationError] = React.useState("")

  function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    setValidationError("")
    const blueprintOverrides = { ...settings.blueprintOverrides }
    if (removed) {
      for (const [key, assignment] of Object.entries(blueprintOverrides)) {
        if (assignment.poolId !== removed.id) continue
        if (assignment.imageRef) blueprintOverrides[key] = { imageRef: assignment.imageRef }
        else delete blueprintOverrides[key]
      }
      onSave({ pools: settings.pools.filter(item => item.id !== removed.id), blueprintOverrides })
    } else if (blueprint) {
      if (imageRef.trim() || poolId) {
        blueprintOverrides[blueprint.id] = { imageRef: imageRef.trim() || undefined, poolId: poolId || undefined }
      } else delete blueprintOverrides[blueprint.id]
      onSave({ pools: settings.pools, blueprintOverrides })
    } else {
      if (!pool && settings.pools.some(item => item.id === id)) {
        setValidationError("A sandbox pool with this ID already exists.")
        return
      }
      const updated = { ...pool, id, name: name.trim(), nodePool: nodePool.trim(), runtimeClassName: runtimeClassName.trim() || undefined }
      onSave({ pools: pool ? settings.pools.map(item => item.id === pool.id ? updated : item) : [...settings.pools, updated], blueprintOverrides })
    }
  }

  return <ManagementDialog open onOpenChange={open => { if (!open) onClose() }}
    title={removed ? `Delete ${removed.name}?` : blueprint ? `Configure ${blueprint.name}` : pool ? `Edit ${pool.name}` : "Add sandbox pool"}
    footer={<Button type="submit" form="sandbox-settings" disabled={busy}
      variant={removed ? "destructive" : "default"}>{removed ? "Delete pool" : "Save"}</Button>}>
    <form id="sandbox-settings" className="management-form" onSubmit={submit}>
      {removed ? <p>Blueprints assigned to this pool will use their default placement. Their image overrides will stay in place.</p> :
        blueprint ? <>
          <Field label="Runner image override" hint="Leave blank to use the default image.">
            <input value={imageRef} placeholder={blueprint.defaultImageRef} onChange={event => setImageRef(event.target.value)} />
          </Field>
          <Field label="Sandbox pool">
            <select value={poolId} onChange={event => setPoolId(event.target.value)}>
              <option value="">Use default placement</option>
              {settings.pools.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>
        </> : <>
          <Field label="Pool ID" hint="Use lowercase letters, numbers, and hyphens.">
            <input required disabled={Boolean(pool)} maxLength={63} pattern={"[a-z0-9](?:[a-z0-9\\-]*[a-z0-9])?"}
              value={id} onChange={event => setId(event.target.value)} />
          </Field>
          <Field label="Name"><input required value={name} onChange={event => setName(event.target.value)} /></Field>
          <Field label="Node pool" hint="Enter the name of an existing Kubernetes node pool.">
            <input required value={nodePool} onChange={event => setNodePool(event.target.value)} />
          </Field>
          <Field label="Runtime class (optional)">
            <input value={runtimeClassName} onChange={event => setRuntimeClassName(event.target.value)} />
          </Field>
        </>}
      {(error || validationError) && <ErrorNotice>{validationError || error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

function InstallGitSandboxDialog({ open, onClose, onInstalled }: {
  open: boolean
  onClose: () => void
  onInstalled: (plugin: SandboxPlugin) => void
}) {
  const [repoUrl, setRepoUrl] = React.useState("")
  const [gitRef, setGitRef] = React.useState("")
  const [subpath, setSubpath] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!repoUrl.trim() || busy) return
    setBusy(true); setError("")
    try {
      const { sandbox } = await api.installGitSandbox({
        repoUrl: repoUrl.trim(),
        gitRef: gitRef.trim() || undefined,
        subpath: subpath.trim() || undefined,
      })
      onInstalled(sandbox)
      setRepoUrl(""); setGitRef(""); setSubpath("")
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <ManagementDialog open={open} onOpenChange={v => { if (!v && !busy) onClose() }}
    title="Install sandbox plugin from Git"
    description="Point to a Git repository containing a sandbox.yaml manifest."
    footer={<Button type="submit" form="install-git-sandbox" disabled={busy || !repoUrl.trim()}>
      {busy ? "Installing…" : "Install plugin"}
    </Button>}>
    <form id="install-git-sandbox" className="management-form" onSubmit={submit}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Field label="Repository URL" hint="HTTPS URL, github:owner/repo, or local path.">
        <input autoFocus required placeholder="https://github.com/my-org/moyai-sandbox-java" value={repoUrl} onChange={e => setRepoUrl(e.target.value)} />
      </Field>
      <Field label="Branch, tag, or commit SHA (optional)">
        <input placeholder="main" value={gitRef} onChange={e => setGitRef(e.target.value)} />
      </Field>
      <Field label="Subpath (optional)" hint="Directory inside the repo if sandbox.yaml is not at root.">
        <input placeholder="sandboxes/finance-restricted" value={subpath} onChange={e => setSubpath(e.target.value)} />
      </Field>
    </form>
  </ManagementDialog>
}

function CreateSandboxDialog({ open, templates, onClose, onCreated }: {
  open: boolean
  templates: SandboxPlugin[]
  onClose: () => void
  onCreated: (plugin: SandboxPlugin) => void
}) {
  const [id, setId] = React.useState("")
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [extendsId, setExtendsId] = React.useState("ubuntu-dev")
  const [imageRef, setImageRef] = React.useState("")
  const [runAsRoot, setRunAsRoot] = React.useState(false)
  const [allowSudo, setAllowSudo] = React.useState(false)
  const [cleanupMode, setCleanupMode] = React.useState<"idle_timeout" | "after_turn">("after_turn")
  const [runtimeClassName, setRuntimeClassName] = React.useState("")
  const [nodePool, setNodePool] = React.useState("")
  const [egress, setEgress] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!id.trim() || !name.trim() || busy) return
    setBusy(true); setError("")
    try {
      const allowlist = egress.split(",").map(s => s.trim()).filter(Boolean)
      const { sandbox } = await api.createSandbox({
        id: id.trim(),
        name: name.trim(),
        description: description.trim(),
        version: "1.0.0",
        enabled: true,
        extendsTemplateId: extendsId || undefined,
        imageRef: imageRef.trim() || undefined,
        security: {
          runAsRoot,
          allowSudo,
          allowPrivilegeEscalation: runAsRoot || allowSudo,
          readOnlyRootFilesystem: false,
        },
        placement: {
          runtimeClassName: runtimeClassName.trim() || undefined,
          nodePool: nodePool.trim() || undefined,
          nodeSelector: {},
          tolerations: [],
        },
        network: allowlist.length > 0 ? { mode: "restricted", egressAllowlist: allowlist } : undefined,
        lifecycle: { cleanupMode, idleTimeoutSeconds: 300, warmPoolMin: 0, warmPoolMax: 0 },
      })
      onCreated(sandbox)
      setId(""); setName(""); setDescription(""); setImageRef(""); setRuntimeClassName(""); setNodePool(""); setEgress("")
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <ManagementDialog open={open} onOpenChange={v => { if (!v && !busy) onClose() }}
    title="New sandbox plugin from template"
    description="Extend a maintained template with custom security, placement, network, or image settings."
    footer={<Button type="submit" form="create-sandbox-plugin" disabled={busy || !id.trim() || !name.trim()}>
      {busy ? "Creating…" : "Create plugin"}
    </Button>}>
    <form id="create-sandbox-plugin" className="management-form" onSubmit={submit}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Field label="Plugin ID" hint="Lowercase letters, numbers, and hyphens (e.g. finance-restricted).">
        <input autoFocus required pattern="[a-z0-9][a-z0-9-]{1,62}" placeholder="finance-restricted" value={id} onChange={e => setId(e.target.value)} />
      </Field>
      <Field label="Display name">
        <input required placeholder="Finance (Non-Root)" value={name} onChange={e => setName(e.target.value)} />
      </Field>
      <Field label="Description">
        <input placeholder="Locked-down Ubuntu sandbox for finance bots" value={description} onChange={e => setDescription(e.target.value)} />
      </Field>
      <Field label="Base template">
        <select value={extendsId} onChange={e => setExtendsId(e.target.value)}>
          {templates.map(t => <option key={t.id} value={t.id}>{t.name} ({t.id})</option>)}
        </select>
      </Field>
      <Field label="Custom container image (optional)" hint="Leave blank to inherit the base template image.">
        <input placeholder="ghcr.io/my-org/moyai-sandbox-java:1.0.0" value={imageRef} onChange={e => setImageRef(e.target.value)} />
      </Field>
      <Field label="Cleanup policy">
        <select value={cleanupMode} onChange={e => setCleanupMode(e.target.value as "idle_timeout" | "after_turn")}>
          <option value="after_turn">Delete pod after each turn (checkpoint /workspace)</option>
          <option value="idle_timeout">Keep warm until idle timeout</option>
        </select>
      </Field>
      <label className="management-check"><input type="checkbox" checked={allowSudo} onChange={e => setAllowSudo(e.target.checked)} />Allow passwordless sudo</label>
      <label className="management-check"><input type="checkbox" checked={runAsRoot} onChange={e => setRunAsRoot(e.target.checked)} />Run container as root (UID 0)</label>
      <Field label="Kubernetes RuntimeClass (optional)">
        <input placeholder="gvisor" value={runtimeClassName} onChange={e => setRuntimeClassName(e.target.value)} />
      </Field>
      <Field label="Node pool (optional)">
        <input placeholder="finance-sandboxes" value={nodePool} onChange={e => setNodePool(e.target.value)} />
      </Field>
      <Field label="Egress allowlist (optional)" hint="Comma-separated hostnames or CIDRs. Leave blank for default egress.">
        <input placeholder="internal-api.corp.local, pypi.org" value={egress} onChange={e => setEgress(e.target.value)} />
      </Field>
    </form>
  </ManagementDialog>
}
