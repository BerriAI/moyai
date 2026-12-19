import React from "react"
import { Box, GitBranch, Play, Plus, RefreshCw, Shield, Trash2 } from "lucide-react"
import { SANDBOX_PLUGIN_ID_PATTERN, type SandboxPlugin } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"

function privilegeLabel(plugin: SandboxPlugin): string {
  if (plugin.security.runAsRoot) return "Root"
  if (plugin.security.allowSudo) return "Sudo"
  return "Non-root"
}

function cleanupLabel(plugin: SandboxPlugin): string {
  return plugin.lifecycle.cleanupMode === "after_turn" ? "Cleanup after turn" : "Idle timeout"
}

export function SandboxesSettings() {
  const [sandboxes, setSandboxes] = React.useState<SandboxPlugin[]>([])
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
      const { sandboxes: list } = await api.listSandboxes()
      setSandboxes(list)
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
      setNotice(`Synced ${sandbox.name} (${sandbox.commitSha?.slice(0, 7) ?? "latest"}).`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function testPlugin(plugin: SandboxPlugin) {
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
      setNotice(`Deleted sandbox plugin "${plugin.name}".`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const builtins = sandboxes.filter(p => p.source === "builtin")
  const custom = sandboxes.filter(p => p.source !== "builtin")

  return <section className="settings-section">
    <PanelHeader title="Sandbox plugins" description="Maintained sandbox templates and custom Git-repo plugins assignable per bot.">
      <Button variant="outline" onClick={() => setCreateOpen(true)}><Plus />New from template</Button>
      <Button onClick={() => setInstallOpen(true)}><GitBranch />Install from Git</Button>
    </PanelHeader>

    {error && <ErrorNotice>{error}</ErrorNotice>}
    {notice && <p className="settings-note" role="status">{notice}</p>}

    {loading ? <p className="management-muted" role="status">Loading sandbox plugins…</p> : <>
      <h3 className="settings-subhead">Maintained templates ({builtins.length})</h3>
      <div className="settings-list">
        {builtins.map(plugin => <SandboxRow key={plugin.id} plugin={plugin} busy={busyId === plugin.id}
          onTest={() => void testPlugin(plugin)} />)}
      </div>

      <h3 className="settings-subhead" style={{ marginTop: 24 }}>Custom plugins ({custom.length})</h3>
      {custom.length === 0 ? (
        <EmptyState icon={Box} title="No custom sandbox plugins yet"
          description="Install a Git repository containing sandbox.yaml or create a custom plugin from a maintained template." />
      ) : (
        <div className="settings-list">
          {custom.map(plugin => <SandboxRow key={plugin.id} plugin={plugin} busy={busyId === plugin.id}
            onSync={plugin.repoUrl ? () => void syncPlugin(plugin) : undefined}
            onTest={() => void testPlugin(plugin)}
            onDelete={() => void removePlugin(plugin)} />)}
        </div>
      )}
    </>}

    <InstallGitSandboxDialog open={installOpen} onClose={() => setInstallOpen(false)}
      onInstalled={sandbox => {
        setSandboxes(prev => [...prev.filter(p => p.id !== sandbox.id), sandbox])
        setNotice(`Installed "${sandbox.name}" from ${sandbox.repoUrl} (${sandbox.commitSha?.slice(0, 7) ?? "HEAD"}).`)
      }} />

    <CreateSandboxDialog open={createOpen} templates={builtins} onClose={() => setCreateOpen(false)}
      onCreated={sandbox => {
        setSandboxes(prev => [...prev.filter(p => p.id !== sandbox.id), sandbox])
        setNotice(`Created sandbox plugin "${sandbox.name}".`)
      }} />
  </section>
}

function SandboxRow({ plugin, busy, onSync, onTest, onDelete }: {
  plugin: SandboxPlugin
  busy: boolean
  onSync?: () => void
  onTest: () => void
  onDelete?: () => void
}) {
  return <article className="management-row">
    <div className="management-row-copy">
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <strong>{plugin.name}</strong>
        <code className="settings-tag">{plugin.id}</code>
        <span className="settings-tag">{plugin.source === "builtin" ? "Built-in" : plugin.repoUrl ? "Git plugin" : "Custom"}</span>
        <span className="settings-tag"><Shield size={12} style={{ display: "inline", marginRight: 4 }} />{privilegeLabel(plugin)}</span>
        <span className="settings-tag">{cleanupLabel(plugin)}</span>
        {plugin.placement.runtimeClassName && <span className="settings-tag">{plugin.placement.runtimeClassName}</span>}
        {plugin.placement.nodePool && <span className="settings-tag">pool: {plugin.placement.nodePool}</span>}
      </div>
      {plugin.description && <p>{plugin.description}</p>}
      <p className="management-muted" style={{ fontSize: 12 }}>
        Image: <code>{plugin.imageRef}</code>
        {" · "}CPU {plugin.resources.cpuLimit} / RAM {plugin.resources.memoryLimit}
        {plugin.repoUrl && <>{" · "}Repo: <code>{plugin.repoUrl}</code>{plugin.commitSha ? ` @ ${plugin.commitSha.slice(0, 7)}` : ""}</>}
      </p>
    </div>
    <div className="management-actions">
      {onSync && <Button variant="outline" size="sm" disabled={busy} onClick={onSync}><RefreshCw size={14} />Sync</Button>}
      <Button variant="outline" size="sm" disabled={busy} onClick={onTest}><Play size={14} />Test</Button>
      {onDelete && <Button variant="ghost" size="sm" disabled={busy} onClick={onDelete}><Trash2 size={14} />Delete</Button>}
    </div>
  </article>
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
        <input autoFocus required pattern={SANDBOX_PLUGIN_ID_PATTERN} placeholder="finance-restricted" value={id} onChange={e => setId(e.target.value)} />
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
