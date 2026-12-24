import React from "react"
import { Box, GitBranch, Play, Plus, RefreshCw, Shield, Trash2 } from "lucide-react"
import {
  DEFAULT_CHECKPOINT_MAX_BYTES,
  DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS,
  DEFAULT_SANDBOX_READY_TIMEOUT_SECONDS,
  DEFAULT_WARM_POOL_MAX,
  DEFAULT_WARM_POOL_MAX_CONCURRENT_CREATES,
  DEFAULT_WARM_POOL_MIN,
  DEFAULT_WARM_POOL_OVERFLOW,
  type BlueprintOverrideInput,
  type BlueprintSettingsView,
  type RuntimeGlobalSettingsOverrides,
  type RuntimeGlobalSettingsSnapshot,
  type RuntimeSettingsInput,
  type RuntimeSettingsView,
  type SandboxPlugin,
  type SandboxPool,
  type SandboxPoolsConfig,
  type SandboxPoolsView,
  type WarmPoolOverflow,
  memoryRequestExceedsLimit,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ApiError, api } from "../v2-api"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, Select, errorMessage } from "./ManagementUI"

const BYTES_PER_MIB = 1024 * 1024

type PoolBlueprintView = SandboxPoolsView["blueprints"][number]
type PoolEditor = { pool: SandboxPool | null } | { remove: SandboxPool }

function privilegeLabel(plugin: SandboxPlugin): string {
  if (plugin.security.runAsRoot) return "Root"
  if (plugin.security.allowSudo) return "Sudo"
  return "Non-root"
}

function cleanupLabel(plugin: SandboxPlugin): string {
  return plugin.lifecycle.cleanupMode === "after_turn" ? "Cleanup after turn" : "Idle timeout"
}

function overflowLabel(value: WarmPoolOverflow): string {
  return value === "create" ? "Create cold sandbox on demand" : "Queue turns when pool is empty"
}

function bytesToMiB(bytes: number): number {
  return Math.max(1, Math.round(bytes / BYTES_PER_MIB))
}

function parseInteger(label: string, raw: string, min: number, max?: number): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) throw new Error(`${label} must be a whole number.`)
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    throw new Error(max !== undefined ? `${label} must be between ${min} and ${max}.` : `${label} must be at least ${min}.`)
  }
  return value
}

function globalDefaultsFor(settings: RuntimeSettingsView): RuntimeGlobalSettingsSnapshot {
  return settings.defaults ?? {
    sandboxIdleTimeoutSeconds: DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS,
    releaseTaskSandboxesAfterTurn: false,
    openSandboxWarmPoolMin: DEFAULT_WARM_POOL_MIN,
    openSandboxWarmPoolMax: DEFAULT_WARM_POOL_MAX,
    openSandboxWarmPoolMaxConcurrentCreates: DEFAULT_WARM_POOL_MAX_CONCURRENT_CREATES,
    openSandboxWarmPoolOverflow: DEFAULT_WARM_POOL_OVERFLOW,
    openSandboxReadyTimeoutSeconds: DEFAULT_SANDBOX_READY_TIMEOUT_SECONDS,
    checkpointMaxBytes: DEFAULT_CHECKPOINT_MAX_BYTES,
  }
}

function globalOverridesFor(settings: RuntimeSettingsView): RuntimeGlobalSettingsOverrides {
  return settings.overrides ?? {
    sandboxIdleTimeoutSeconds: null,
    releaseTaskSandboxesAfterTurn: null,
    openSandboxWarmPoolMin: null,
    openSandboxWarmPoolMax: null,
    openSandboxWarmPoolMaxConcurrentCreates: null,
    openSandboxWarmPoolOverflow: null,
    openSandboxReadyTimeoutSeconds: null,
    checkpointMaxBytes: null,
  }
}

function hasBlueprintRuntimeOverride(bp?: BlueprintSettingsView): boolean {
  if (!bp) return false
  const { overrides } = bp
  return overrides.cpu !== null
    || overrides.cpuRequest !== null
    || overrides.memory !== null
    || overrides.memoryRequest != null
    || overrides.idleTimeoutSeconds !== null
    || overrides.prepareCommands !== null
}

function fieldHint(overridden: boolean, defaultValue: string, extra?: string): string {
  const state = overridden ? `Overridden · Default: ${defaultValue}` : `Inherited · Default: ${defaultValue}`
  return extra ? `${state}. ${extra}` : state
}

function OverrideBadge({ overridden }: { overridden: boolean }) {
  return <span className={overridden ? "execution-badge execution-badge-override" : "execution-badge"}>
    {overridden ? "Overridden" : "Inherited"}
  </span>
}

export function SessionExecutionSettings() {
  const [sandboxes, setSandboxes] = React.useState<SandboxPlugin[] | null>(null)
  const [poolSettings, setPoolSettings] = React.useState<SandboxPoolsView>()
  const [runtimeSettings, setRuntimeSettings] = React.useState<RuntimeSettingsView>()
  const [poolEditor, setPoolEditor] = React.useState<{ target: PoolEditor; settings: SandboxPoolsView }>()
  const [blueprintEditor, setBlueprintEditor] = React.useState<{
    blueprint: PoolBlueprintView
    plugin?: SandboxPlugin
    runtimeBlueprint?: BlueprintSettingsView
    poolSettings: SandboxPoolsView
  }>()
  const [savingPool, setSavingPool] = React.useState(false)
  const [poolSaveError, setPoolSaveError] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState("")
  const [actionError, setActionError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const [installOpen, setInstallOpen] = React.useState(false)
  const [createOpen, setCreateOpen] = React.useState(false)

  const hasLoadedRef = React.useRef(false)
  const hasRuntimeRef = React.useRef(false)
  const runtimeQueueRef = React.useRef<Promise<unknown>>(Promise.resolve())
  const seqRef = React.useRef(0)
  const sandboxesAppliedRef = React.useRef(0)
  const poolsAppliedRef = React.useRef(0)
  const poolsReadStartedRef = React.useRef(0)
  const poolsRevisionRef = React.useRef<string | null | undefined>(undefined)
  const runtimeAppliedRef = React.useRef(0)
  const runtimeReadStartedRef = React.useRef(0)
  const loadErrorsRef = React.useRef<Partial<Record<"sandboxes" | "pools" | "runtime", { message?: string; at: number }>>>({})

  const setResourceError = React.useCallback((key: "sandboxes" | "pools" | "runtime", at: number, message?: string) => {
    const current = loadErrorsRef.current[key]
    if (current && at < current.at) return
    loadErrorsRef.current[key] = { message, at }
    setLoadError(Object.values(loadErrorsRef.current).map(entry => entry?.message).filter(Boolean).join(" · "))
  }, [])

  const applySandboxes = React.useCallback((startedAt: number, next: React.SetStateAction<SandboxPlugin[] | null>, clearError = false) => {
    if (startedAt < sandboxesAppliedRef.current) return false
    sandboxesAppliedRef.current = startedAt
    setSandboxes(next)
    if (clearError) setResourceError("sandboxes", startedAt, undefined)
    return true
  }, [setResourceError])

  const applyPoolSettings = React.useCallback((startedAt: number, next: SandboxPoolsView) => {
    if (startedAt < poolsAppliedRef.current) return false
    poolsAppliedRef.current = startedAt
    poolsRevisionRef.current = next.revision
    setPoolSettings(next)
    setResourceError("pools", startedAt, undefined)
    return true
  }, [setResourceError])

  const applyRuntimeSettings = React.useCallback((startedAt: number, next: RuntimeSettingsView) => {
    if (startedAt < runtimeAppliedRef.current) return false
    runtimeAppliedRef.current = startedAt
    hasRuntimeRef.current = true
    setRuntimeSettings(next)
    setResourceError("runtime", startedAt, undefined)
    return true
  }, [setResourceError])

  const reloadPools = React.useCallback(async () => {
    const startedAt = ++seqRef.current
    poolsReadStartedRef.current = startedAt
    const next = await api.getSandboxPools()
    applyPoolSettings(startedAt, next)
  }, [applyPoolSettings])

  const reloadRuntime = React.useCallback(async () => {
    const startedAt = ++seqRef.current
    runtimeReadStartedRef.current = startedAt
    const next = await api.runtimeSettings()
    applyRuntimeSettings(startedAt, next)
  }, [applyRuntimeSettings])

  const savePools = React.useCallback(async (input: SandboxPoolsConfig & { revision: string | null }): Promise<SandboxPoolsView> => {
    const startedAt = ++seqRef.current
    const next = await api.updateSandboxPools(input)
    if (poolsReadStartedRef.current > startedAt) {
      if (poolsAppliedRef.current < startedAt || (poolsRevisionRef.current === input.revision && next.revision !== input.revision)) {
        applyPoolSettings(++seqRef.current, next)
      }
      void reloadPools().catch(() => {})
    } else {
      applyPoolSettings(startedAt, next)
    }
    return next
  }, [applyPoolSettings, reloadPools])

  const saveRuntime = React.useCallback((input: RuntimeSettingsInput): Promise<RuntimeSettingsView> => {
    const run = runtimeQueueRef.current.then(async () => {
      const startedAt = ++seqRef.current
      const next = await api.saveRuntimeSettings(input)
      if (runtimeReadStartedRef.current > startedAt) {
        if (runtimeAppliedRef.current < startedAt) {
          applyRuntimeSettings(++seqRef.current, next)
        }
        void reloadRuntime().catch(() => {})
      } else {
        applyRuntimeSettings(startedAt, next)
      }
      return next
    })
    runtimeQueueRef.current = run.catch(() => {})
    return run
  }, [applyRuntimeSettings, reloadRuntime])

  const refresh = React.useCallback(async (options?: { preserveRuntime?: boolean }) => {
    if (!hasLoadedRef.current) setLoading(true)
    const startedAt = ++seqRef.current
    const skipRuntime = Boolean(options?.preserveRuntime && hasRuntimeRef.current)
    poolsReadStartedRef.current = startedAt
    if (!skipRuntime) runtimeReadStartedRef.current = startedAt
    try {
      const [sandboxesRes, poolsRes, runtimeRes] = await Promise.allSettled([
        api.listSandboxes(),
        api.getSandboxPools(),
        skipRuntime ? Promise.resolve(undefined) : api.runtimeSettings(),
      ])
      if (sandboxesRes.status === "fulfilled") {
        applySandboxes(startedAt, sandboxesRes.value.sandboxes, true)
      } else if (startedAt >= sandboxesAppliedRef.current) {
        setResourceError("sandboxes", startedAt, `Plugins: ${errorMessage(sandboxesRes.reason)}`)
      }
      if (poolsRes.status === "fulfilled") {
        applyPoolSettings(startedAt, poolsRes.value)
      } else if (startedAt >= poolsAppliedRef.current) {
        setResourceError("pools", startedAt, `Sandbox pools: ${errorMessage(poolsRes.reason)}`)
      }
      if (runtimeRes.status === "fulfilled") {
        if (runtimeRes.value) {
          applyRuntimeSettings(startedAt, runtimeRes.value)
        }
      } else if (startedAt >= runtimeAppliedRef.current) {
        setResourceError("runtime", startedAt, `Runtime settings: ${errorMessage(runtimeRes.reason)}`)
      }
      if (sandboxesRes.status === "fulfilled" || poolsRes.status === "fulfilled" || runtimeRes.status === "fulfilled") {
        hasLoadedRef.current = true
      }
      return { poolsOk: poolsRes.status === "fulfilled" || poolsAppliedRef.current > startedAt }
    } finally {
      setLoading(false)
    }
  }, [applyPoolSettings, applyRuntimeSettings, applySandboxes, setResourceError])

  React.useEffect(() => { void refresh() }, [refresh])

  async function syncPlugin(plugin: SandboxPlugin) {
    setBusyId(plugin.id); setActionError(""); setNotice("")
    try {
      const { sandbox } = await api.syncGitSandbox(plugin.id)
      applySandboxes(++seqRef.current, prev => prev ? prev.map(p => (p.id === sandbox.id ? sandbox : p)) : prev)
      await reloadPools()
      setNotice(`Synced ${sandbox.name} (${sandbox.commitSha?.slice(0, 7) ?? "latest"}).`)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function testPlugin(plugin: { id: string; name: string }) {
    setBusyId(plugin.id); setActionError(""); setNotice("")
    try {
      const result = await api.testSandbox(plugin.id)
      setNotice(`Test passed for ${plugin.name}: sandbox ${result.sandboxId} ready in ${result.durationMs} ms.`)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function removePlugin(plugin: SandboxPlugin) {
    setBusyId(plugin.id); setActionError(""); setNotice("")
    try {
      await api.deleteSandbox(plugin.id)
      applySandboxes(++seqRef.current, prev => prev ? prev.filter(p => p.id !== plugin.id) : prev)
      await reloadPools()
      setNotice(`Deleted sandbox plugin "${plugin.name}".`)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  async function savePoolSettings(next: SandboxPoolsConfig) {
    if (!poolEditor) return
    setSavingPool(true)
    setPoolSaveError("")
    setNotice("")
    try {
      await savePools({ ...next, revision: poolEditor.settings.revision })
      setPoolEditor(undefined)
      setNotice("Sandbox pool settings saved.")
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setPoolEditor(undefined)
        await refresh({ preserveRuntime: true })
        setNotice("Sandbox settings changed while you were editing. Reopen the editor to apply your changes.")
      } else {
        setPoolSaveError(errorMessage(err))
      }
    } finally {
      setSavingPool(false)
    }
  }

  const builtins = sandboxes?.filter(p => p.source === "builtin") ?? []
  const custom = sandboxes?.filter(p => p.source !== "builtin") ?? []
  const blueprintsById = new Map(poolSettings?.blueprints.map(bp => [bp.id, bp]))
  const runtimeBlueprintsById = new Map(runtimeSettings?.blueprints.map(bp => [bp.id, bp]))
  const catalogBlueprints = sandboxes
    ? (poolSettings?.blueprints.filter(bp => !sandboxes.some(plugin => plugin.id === bp.id)) ?? [])
    : []

  const assignedCounts = React.useMemo(() => {
    const counts = new Map<string, number>()
    if (!poolSettings) return counts
    for (const bp of poolSettings.blueprints) {
      const poolId = poolSettings.blueprintOverrides[bp.id]?.poolId
      if (poolId) counts.set(poolId, (counts.get(poolId) ?? 0) + 1)
    }
    return counts
  }, [poolSettings])

  function openPoolEditor(target: PoolEditor) {
    if (!poolSettings) return
    setPoolSaveError("")
    setPoolEditor({ target, settings: poolSettings })
  }

  function openBlueprintEditor(blueprint: PoolBlueprintView, plugin?: SandboxPlugin) {
    if (!poolSettings) return
    setBlueprintEditor({
      blueprint,
      plugin,
      runtimeBlueprint: runtimeBlueprintsById.get(blueprint.id),
      poolSettings,
    })
  }

  function blueprintRow(blueprint: PoolBlueprintView, plugin?: SandboxPlugin) {
    const override = poolSettings?.blueprintOverrides[blueprint.id]
    const pool = poolSettings?.pools.find(item => item.id === override?.poolId)
    const runtimeBlueprint = runtimeBlueprintsById.get(blueprint.id)
    const overridden = Boolean(override?.poolId || override?.imageRef || hasBlueprintRuntimeOverride(runtimeBlueprint))
    return <BlueprintRow
      key={blueprint.id}
      azure={azure}
      blueprint={blueprint}
      plugin={plugin}
      pool={pool}
      imageOverridden={Boolean(override?.imageRef)}
      runtimeBlueprint={runtimeBlueprint}
      overridden={overridden}
      busy={busyId === blueprint.id}
      onConfigure={() => openBlueprintEditor(blueprint, plugin)}
      onSync={plugin?.repoUrl ? () => void syncPlugin(plugin) : undefined}
      onTest={() => void testPlugin(blueprint)}
      onDelete={plugin?.source === "custom" ? () => void removePlugin(plugin) : undefined}
    />
  }

  const azure = Boolean(poolSettings?.azure)

  return <section className="settings-section">
    <PanelHeader
      title="Session execution"
      description={azure
        ? "Sessions run in Azure Container Apps Sandboxes. Manage their resources and lifecycle here. The sandbox group and disk image are set at install time."
        : "Manage sandbox pools, blueprints, and global warm pool and lifecycle fallbacks. Saved changes apply live without restarting pods."}
    />

    {loadError && <ErrorNotice>{loadError}</ErrorNotice>}
    {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    {notice && <p className="settings-note" role="status">{notice}</p>}

    {loading ? <p className="management-muted" role="status">Loading session execution settings…</p> : <>
      {poolSettings && azure && <section className="settings-section-group">
        <h2 className="settings-subheading">Sandbox</h2>
        <div className="settings-list">{poolSettings.blueprints.map(blueprint => blueprintRow(blueprint))}</div>
      </section>}

      {poolSettings && !azure && <section className="settings-section-group">
        <div className="settings-section-header">
          <div>
            <h2 className="settings-subheading">Sandbox pools</h2>
            <p className="management-muted">A blueprint defines what image and resources run. Its assigned pool defines which Kubernetes nodes run it. Multiple blueprints can share a pool.</p>
          </div>
          <Button variant="outline" onClick={() => openPoolEditor({ pool: null })}><Plus />Add pool</Button>
        </div>
        {poolSettings.pools.length === 0 ? <EmptyState
          icon={Box}
          title="No sandbox pools yet"
          description="Add an existing Kubernetes node pool to assign blueprints to it."
        /> : <div className="settings-list">
          {poolSettings.pools.map(pool => {
            const count = assignedCounts.get(pool.id) ?? 0
            return <article className="management-row" key={pool.id}>
              <div className="management-row-copy">
                <div className="execution-row-title">
                  <strong>{pool.name}</strong>
                  <code className="settings-tag">{pool.id}</code>
                  <span className="execution-badge">{count === 0 ? "No blueprints" : count === 1 ? "1 blueprint" : `${count} blueprints`}</span>
                </div>
                <p>
                  Node pool: <code>{pool.nodePool}</code>
                  {pool.runtimeClassName && <> · Runtime class: <code>{pool.runtimeClassName}</code></>}
                </p>
              </div>
              <div className="management-actions">
                <Button variant="outline" size="sm" onClick={() => openPoolEditor({ pool })}>Edit</Button>
                <Button variant="ghost" size="sm" onClick={() => openPoolEditor({ remove: pool })}><Trash2 size={14} />Delete</Button>
              </div>
            </article>
          })}
        </div>}
      </section>}

      {poolSettings && !azure && <section className="settings-section-group">
        <div className="settings-section-header">
          <div>
            <h2 className="settings-subheading">Blueprints &amp; sandbox plugins</h2>
            <p className="management-muted">Configure each blueprint's pool placement, container image, resources, idle timeout, and prepare commands in one place.</p>
          </div>
          <div className="management-actions">
            <Button variant="outline" disabled={builtins.length === 0} onClick={() => setCreateOpen(true)}><Plus />New from template</Button>
            <Button onClick={() => setInstallOpen(true)}><GitBranch />Install from Git</Button>
          </div>
        </div>

        {sandboxes === null ? (
          <>
            <p className="management-muted">Plugin details are temporarily unavailable; showing blueprint placement and resource controls only.</p>
            <div className="settings-list">{poolSettings.blueprints.map(blueprint => blueprintRow(blueprint))}</div>
          </>
        ) : (
          <>
            <h3 className="settings-subhead">Built-in blueprints ({catalogBlueprints.length})</h3>
            <div className="settings-list">{catalogBlueprints.map(blueprint => blueprintRow(blueprint))}</div>

            <h3 className="settings-subhead">Maintained templates ({builtins.length})</h3>
            <div className="settings-list">
              {builtins.map(plugin => {
                const blueprint = blueprintsById.get(plugin.id)
                return blueprint && blueprintRow(blueprint, plugin)
              })}
            </div>

            <h3 className="settings-subhead">Custom plugins ({custom.length})</h3>
            {custom.length === 0 ? (
              <EmptyState
                icon={Box}
                title="No custom sandbox plugins yet"
                description="Install a Git repository containing sandbox.yaml or create a custom plugin from a maintained template."
              />
            ) : (
              <div className="settings-list">
                {custom.map(plugin => {
                  const blueprint = blueprintsById.get(plugin.id)
                  return blueprint && blueprintRow(blueprint, plugin)
                })}
              </div>
            )}
          </>
        )}
      </section>}

      {runtimeSettings && <>
        {!azure && <WarmPoolSection
          settings={runtimeSettings}
          onSaveRuntime={saveRuntime}
        />}
        <LifecycleSection
          settings={runtimeSettings}
          onSaveRuntime={saveRuntime}
        />
      </>}
    </>}

    <InstallGitSandboxDialog
      open={installOpen}
      onClose={() => setInstallOpen(false)}
      onInstalled={sandbox => {
        applySandboxes(++seqRef.current, prev => prev ? [...prev.filter(p => p.id !== sandbox.id), sandbox] : prev)
        void refresh({ preserveRuntime: true })
        setNotice(`Installed "${sandbox.name}" from ${sandbox.repoUrl} (${sandbox.commitSha?.slice(0, 7) ?? "HEAD"}).`)
      }}
    />

    <CreateSandboxDialog
      open={createOpen}
      templates={builtins}
      onClose={() => setCreateOpen(false)}
      onCreated={sandbox => {
        applySandboxes(++seqRef.current, prev => prev ? [...prev.filter(p => p.id !== sandbox.id), sandbox] : prev)
        void refresh({ preserveRuntime: true })
        setNotice(`Created sandbox plugin "${sandbox.name}".`)
      }}
    />

    {poolEditor && <PoolDialog
      editor={poolEditor.target}
      settings={poolEditor.settings}
      busy={savingPool}
      error={poolSaveError}
      onClose={() => { if (!savingPool) setPoolEditor(undefined) }}
      onSave={next => void savePoolSettings(next)}
    />}

    {blueprintEditor && <BlueprintConfigDialog
      blueprint={blueprintEditor.blueprint}
      plugin={blueprintEditor.plugin}
      runtimeBlueprint={blueprintEditor.runtimeBlueprint}
      poolSettings={blueprintEditor.poolSettings}
      onClose={() => setBlueprintEditor(undefined)}
      onPoolConflict={async (conflictMessage) => {
        setBlueprintEditor(undefined)
        const { poolsOk } = await refresh({ preserveRuntime: true })
        const base = conflictMessage ?? "Sandbox settings changed while you were editing."
        setNotice(poolsOk
          ? `${base} Reloaded latest pools; reopen the editor to apply your changes.`
          : `${base} Could not reload latest pools; refresh the page before retrying.`)
      }}
      onSavePools={savePools}
      onSaveRuntime={saveRuntime}
      onSaved={message => {
        setBlueprintEditor(undefined)
        setNotice(message)
      }}
    />}
  </section>
}

function BlueprintRow({
  azure,
  blueprint,
  plugin,
  pool,
  imageOverridden,
  runtimeBlueprint,
  overridden,
  busy,
  onConfigure,
  onSync,
  onTest,
  onDelete,
}: {
  azure: boolean
  blueprint: PoolBlueprintView
  plugin?: SandboxPlugin
  pool?: SandboxPool
  imageOverridden: boolean
  runtimeBlueprint?: BlueprintSettingsView
  overridden: boolean
  busy: boolean
  onConfigure: () => void
  onSync?: () => void
  onTest: () => void
  onDelete?: () => void
}) {
  const cpu = runtimeBlueprint ? runtimeBlueprint.effective.cpu : plugin?.resources.cpuLimit
  const cpuRequest = runtimeBlueprint ? runtimeBlueprint.effective.cpuRequest : plugin?.resources.cpuRequest
  const memory = runtimeBlueprint ? runtimeBlueprint.effective.memory : plugin?.resources.memoryLimit
  const idleTimeout = runtimeBlueprint
    ? (runtimeBlueprint.effective.idleTimeoutSeconds === 0 ? "release after turn" : `${runtimeBlueprint.effective.idleTimeoutSeconds}s`)
    : plugin
      ? (plugin.lifecycle.cleanupMode === "after_turn" ? "release after turn" : `${plugin.lifecycle.idleTimeoutSeconds}s`)
      : undefined
  const prepareCount = runtimeBlueprint ? runtimeBlueprint.effective.prepareCommands.length : (plugin?.prepareCommands.length ?? 0)

  return <article className="management-row">
    <div className="management-row-copy">
      <div className="execution-row-title">
        <strong>{blueprint.name}</strong>
        <code className="settings-tag">{blueprint.id}</code>
        <span className="settings-tag">{!plugin ? "Built-in" : plugin.source === "builtin" ? "Template" : plugin.repoUrl ? "Git plugin" : "Custom"}</span>
        <OverrideBadge overridden={overridden} />
        {plugin && <><span className="settings-tag"><Shield size={12} style={{ display: "inline", marginRight: 4 }} />{privilegeLabel(plugin)}</span>
          <span className="settings-tag">{cleanupLabel(plugin)}</span></>}
        {(pool?.runtimeClassName ?? plugin?.placement.runtimeClassName) &&
          <span className="settings-tag">{pool?.runtimeClassName ?? plugin?.placement.runtimeClassName}</span>}
      </div>
      {!azure && (plugin?.description || runtimeBlueprint?.description) && <p>{plugin?.description || runtimeBlueprint?.description}</p>}
      <p className="management-muted" style={{ fontSize: 12 }}>
        {azure ? "Disk image: " : <>
          Pool: {pool ? pool.name : "Default placement"}
          {!pool && blueprint.nodePool && <> (uses <code>{blueprint.nodePool}</code>)</>}
          {" · "}Image:{" "}
        </>}
        <code>{blueprint.imageRef}</code>{imageOverridden && " (overridden)"}
        {cpu && memory && <>{" · "}CPU {cpu}{cpuRequest && !azure ? ` (req ${cpuRequest})` : ""} / RAM {memory}</>}
        {idleTimeout && <>{" · "}Idle {idleTimeout}</>}
        {prepareCount > 0 && <>{" · "}{prepareCount} prepare {prepareCount === 1 ? "command" : "commands"}</>}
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

function WarmPoolSection({ settings, onSaveRuntime }: {
  settings: RuntimeSettingsView
  onSaveRuntime: (input: RuntimeSettingsInput) => Promise<RuntimeSettingsView>
}) {
  const defaults = globalDefaultsFor(settings)
  const overrides = globalOverridesFor(settings)
  const hasOverride = overrides.openSandboxWarmPoolMin !== null
    || overrides.openSandboxWarmPoolMax !== null
    || overrides.openSandboxWarmPoolMaxConcurrentCreates !== null
    || overrides.openSandboxWarmPoolOverflow !== null

  const [min, setMin] = React.useState(String(settings.openSandboxWarmPoolMin))
  const [max, setMax] = React.useState(String(settings.openSandboxWarmPoolMax))
  const [maxCreates, setMaxCreates] = React.useState(String(settings.openSandboxWarmPoolMaxConcurrentCreates))
  const [overflow, setOverflow] = React.useState<WarmPoolOverflow>(settings.openSandboxWarmPoolOverflow)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")

  React.useEffect(() => {
    setMin(String(settings.openSandboxWarmPoolMin))
    setMax(String(settings.openSandboxWarmPoolMax))
    setMaxCreates(String(settings.openSandboxWarmPoolMaxConcurrentCreates))
    setOverflow(settings.openSandboxWarmPoolOverflow)
  }, [
    settings.openSandboxWarmPoolMin,
    settings.openSandboxWarmPoolMax,
    settings.openSandboxWarmPoolMaxConcurrentCreates,
    settings.openSandboxWarmPoolOverflow,
  ])

  const dirty = min.trim() !== String(settings.openSandboxWarmPoolMin)
    || max.trim() !== String(settings.openSandboxWarmPoolMax)
    || maxCreates.trim() !== String(settings.openSandboxWarmPoolMaxConcurrentCreates)
    || overflow !== settings.openSandboxWarmPoolOverflow

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setError("")
    setNotice("")
    setBusy(true)
    try {
      const parsedMin = parseInteger("Warm pool min", min, 0)
      const parsedMax = parseInteger("Warm pool max", max, 0)
      const parsedCreates = parseInteger("Max concurrent creates", maxCreates, 1)
      if (parsedMin > parsedMax) {
        throw new Error("Warm pool maximum must be at least its minimum.")
      }
      const input: RuntimeSettingsInput = {}
      if (min.trim() !== String(settings.openSandboxWarmPoolMin)) {
        input.openSandboxWarmPoolMin = parsedMin === defaults.openSandboxWarmPoolMin ? null : parsedMin
      }
      if (max.trim() !== String(settings.openSandboxWarmPoolMax)) {
        input.openSandboxWarmPoolMax = parsedMax === defaults.openSandboxWarmPoolMax ? null : parsedMax
      }
      if (maxCreates.trim() !== String(settings.openSandboxWarmPoolMaxConcurrentCreates)) {
        input.openSandboxWarmPoolMaxConcurrentCreates = parsedCreates === defaults.openSandboxWarmPoolMaxConcurrentCreates ? null : parsedCreates
      }
      if (overflow !== settings.openSandboxWarmPoolOverflow) {
        input.openSandboxWarmPoolOverflow = overflow === defaults.openSandboxWarmPoolOverflow ? null : overflow
      }
      await onSaveRuntime(input)
      setNotice("Warm pool defaults saved.")
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function reset() {
    setError("")
    setNotice("")
    setBusy(true)
    try {
      const next = await onSaveRuntime({
        openSandboxWarmPoolMin: null,
        openSandboxWarmPoolMax: null,
        openSandboxWarmPoolMaxConcurrentCreates: null,
        openSandboxWarmPoolOverflow: null,
      })
      setMin(String(next.openSandboxWarmPoolMin))
      setMax(String(next.openSandboxWarmPoolMax))
      setMaxCreates(String(next.openSandboxWarmPoolMaxConcurrentCreates))
      setOverflow(next.openSandboxWarmPoolOverflow)
      setNotice("Warm pool defaults reset to inherited values.")
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <form className="settings-card" onSubmit={save}>
    <div className="settings-card-body">
      <div className="settings-section-header">
        <div>
          <div className="execution-row-title">
            <h2 className="settings-subheading">Global fallback: Warm pool</h2>
            <OverrideBadge overridden={hasOverride} />
          </div>
          <p className="management-muted">Default warm pool sizing applied across sandboxes unless a blueprint defines its own lifecycle.</p>
        </div>
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="settings-grid-2">
        <Field label="Warm pool min" hint={fieldHint(overrides.openSandboxWarmPoolMin !== null, String(defaults.openSandboxWarmPoolMin))}>
          <input className="management-input" type="number" min={0} value={min}
            onChange={e => { setNotice(""); setMin(e.target.value) }} />
        </Field>
        <Field label="Warm pool max" hint={fieldHint(overrides.openSandboxWarmPoolMax !== null, String(defaults.openSandboxWarmPoolMax))}>
          <input className="management-input" type="number" min={0} value={max}
            onChange={e => { setNotice(""); setMax(e.target.value) }} />
        </Field>
        <Field label="Max concurrent creates" hint={fieldHint(overrides.openSandboxWarmPoolMaxConcurrentCreates !== null, String(defaults.openSandboxWarmPoolMaxConcurrentCreates))}>
          <input className="management-input" type="number" min={1} value={maxCreates}
            onChange={e => { setNotice(""); setMaxCreates(e.target.value) }} />
        </Field>
        <Field label="Overflow policy" hint={fieldHint(overrides.openSandboxWarmPoolOverflow !== null, overflowLabel(defaults.openSandboxWarmPoolOverflow))}>
          <Select value={overflow} onChange={e => { setNotice(""); setOverflow(e.target.value as WarmPoolOverflow) }}>
            <option value="queue">Queue turns when pool is empty</option>
            <option value="create">Create cold sandbox on demand</option>
          </Select>
        </Field>
      </div>
      <div className="management-actions">
        <Button type="submit" disabled={busy || !dirty}>Save warm pool</Button>
        {hasOverride && <Button type="button" variant="outline" disabled={busy} onClick={() => void reset()}>
          Reset warm pool
        </Button>}
        <span role="status" className="management-muted">{notice}</span>
      </div>
    </div>
  </form>
}

function LifecycleSection({ settings, onSaveRuntime }: {
  settings: RuntimeSettingsView
  onSaveRuntime: (input: RuntimeSettingsInput) => Promise<RuntimeSettingsView>
}) {
  const defaults = globalDefaultsFor(settings)
  const overrides = globalOverridesFor(settings)
  const hasOverride = overrides.sandboxIdleTimeoutSeconds !== null
    || overrides.openSandboxReadyTimeoutSeconds !== null
    || overrides.checkpointMaxBytes !== null
    || overrides.releaseTaskSandboxesAfterTurn !== null

  const initialCheckpointMiB = String(bytesToMiB(settings.checkpointMaxBytes))
  const defaultCheckpointMiB = bytesToMiB(defaults.checkpointMaxBytes)

  const [idleTimeout, setIdleTimeout] = React.useState(String(settings.sandboxIdleTimeoutSeconds))
  const [readyTimeout, setReadyTimeout] = React.useState(String(settings.openSandboxReadyTimeoutSeconds))
  const [checkpointMiB, setCheckpointMiB] = React.useState(initialCheckpointMiB)
  const [releaseAfterTurn, setReleaseAfterTurn] = React.useState(settings.releaseTaskSandboxesAfterTurn)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")

  React.useEffect(() => {
    setIdleTimeout(String(settings.sandboxIdleTimeoutSeconds))
    setReadyTimeout(String(settings.openSandboxReadyTimeoutSeconds))
    setCheckpointMiB(String(bytesToMiB(settings.checkpointMaxBytes)))
    setReleaseAfterTurn(settings.releaseTaskSandboxesAfterTurn)
  }, [
    settings.sandboxIdleTimeoutSeconds,
    settings.openSandboxReadyTimeoutSeconds,
    settings.checkpointMaxBytes,
    settings.releaseTaskSandboxesAfterTurn,
  ])

  const dirty = idleTimeout.trim() !== String(settings.sandboxIdleTimeoutSeconds)
    || readyTimeout.trim() !== String(settings.openSandboxReadyTimeoutSeconds)
    || checkpointMiB.trim() !== initialCheckpointMiB
    || releaseAfterTurn !== settings.releaseTaskSandboxesAfterTurn

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setError("")
    setNotice("")
    setBusy(true)
    try {
      const input: RuntimeSettingsInput = {}
      if (idleTimeout.trim() !== String(settings.sandboxIdleTimeoutSeconds)) {
        const parsed = parseInteger("Sandbox idle timeout", idleTimeout, 1)
        input.sandboxIdleTimeoutSeconds = parsed === defaults.sandboxIdleTimeoutSeconds ? null : parsed
      }
      if (readyTimeout.trim() !== String(settings.openSandboxReadyTimeoutSeconds)) {
        const parsed = parseInteger("Sandbox ready timeout", readyTimeout, 1)
        input.openSandboxReadyTimeoutSeconds = parsed === defaults.openSandboxReadyTimeoutSeconds ? null : parsed
      }
      if (checkpointMiB.trim() !== initialCheckpointMiB) {
        const parsedBytes = parseInteger("Checkpoint size limit (MiB)", checkpointMiB, 1, 1024) * BYTES_PER_MIB
        input.checkpointMaxBytes = parsedBytes === defaults.checkpointMaxBytes ? null : parsedBytes
      }
      if (releaseAfterTurn !== settings.releaseTaskSandboxesAfterTurn) {
        input.releaseTaskSandboxesAfterTurn = releaseAfterTurn === defaults.releaseTaskSandboxesAfterTurn ? null : releaseAfterTurn
      }
      await onSaveRuntime(input)
      setNotice("Lifecycle defaults saved.")
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function reset() {
    setError("")
    setNotice("")
    setBusy(true)
    try {
      const next = await onSaveRuntime({
        sandboxIdleTimeoutSeconds: null,
        openSandboxReadyTimeoutSeconds: null,
        checkpointMaxBytes: null,
        releaseTaskSandboxesAfterTurn: null,
      })
      setIdleTimeout(String(next.sandboxIdleTimeoutSeconds))
      setReadyTimeout(String(next.openSandboxReadyTimeoutSeconds))
      setCheckpointMiB(String(bytesToMiB(next.checkpointMaxBytes)))
      setReleaseAfterTurn(next.releaseTaskSandboxesAfterTurn)
      setNotice("Lifecycle defaults reset to inherited values.")
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return <form className="settings-card" onSubmit={save}>
    <div className="settings-card-body">
      <div className="settings-section-header">
        <div>
          <div className="execution-row-title">
            <h2 className="settings-subheading">Global fallback: Lifecycle &amp; checkpoints</h2>
            <OverrideBadge overridden={hasOverride} />
          </div>
          <p className="management-muted">Fallback timeouts, checkpoint size limit, and turn cleanup used when a blueprint does not override them.</p>
        </div>
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="settings-grid-2">
        <Field label="Sandbox idle timeout (seconds)" hint={fieldHint(overrides.sandboxIdleTimeoutSeconds !== null, `${defaults.sandboxIdleTimeoutSeconds}s`)}>
          <input className="management-input" type="number" min={1} value={idleTimeout}
            onChange={e => { setNotice(""); setIdleTimeout(e.target.value) }} />
        </Field>
        <Field label="Sandbox ready timeout (seconds)" hint={fieldHint(overrides.openSandboxReadyTimeoutSeconds !== null, `${defaults.openSandboxReadyTimeoutSeconds}s`)}>
          <input className="management-input" type="number" min={1} value={readyTimeout}
            onChange={e => { setNotice(""); setReadyTimeout(e.target.value) }} />
        </Field>
        <Field label="Checkpoint max size (MiB, max 1024)" hint={fieldHint(overrides.checkpointMaxBytes !== null, `${defaultCheckpointMiB} MiB`)}>
          <input className="management-input" type="number" min={1} max={1024} value={checkpointMiB}
            onChange={e => { setNotice(""); setCheckpointMiB(e.target.value) }} />
        </Field>
      </div>
      <div>
        <label className="management-check">
          <input type="checkbox" checked={releaseAfterTurn}
            onChange={e => { setNotice(""); setReleaseAfterTurn(e.target.checked) }} />
          Release task sandboxes immediately after each turn
        </label>
        <small className="management-muted">{fieldHint(overrides.releaseTaskSandboxesAfterTurn !== null, defaults.releaseTaskSandboxesAfterTurn ? "Enabled" : "Disabled")}</small>
      </div>
      <div className="management-actions">
        <Button type="submit" disabled={busy || !dirty}>Save lifecycle defaults</Button>
        {hasOverride && <Button type="button" variant="outline" disabled={busy} onClick={() => void reset()}>
          Reset lifecycle defaults
        </Button>}
        <span role="status" className="management-muted">{notice}</span>
      </div>
    </div>
  </form>
}

function PoolDialog({ editor, settings, busy, error, onClose, onSave }: {
  editor: PoolEditor
  settings: SandboxPoolsView
  busy: boolean
  error: string
  onClose: () => void
  onSave: (next: SandboxPoolsConfig) => void
}) {
  const pool = "pool" in editor ? editor.pool : undefined
  const removed = "remove" in editor ? editor.remove : undefined
  const [id, setId] = React.useState(pool?.id ?? "")
  const [name, setName] = React.useState(pool?.name ?? "")
  const [nodePool, setNodePool] = React.useState(pool?.nodePool ?? "")
  const [runtimeClassName, setRuntimeClassName] = React.useState(pool?.runtimeClassName ?? "")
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
      return
    }
    if (!pool && settings.pools.some(item => item.id === id)) {
      setValidationError("A sandbox pool with this ID already exists.")
      return
    }
    const updated = { ...pool, id, name: name.trim(), nodePool: nodePool.trim(), runtimeClassName: runtimeClassName.trim() || undefined }
    onSave({
      pools: pool ? settings.pools.map(item => item.id === pool.id ? updated : item) : [...settings.pools, updated],
      blueprintOverrides,
    })
  }

  return <ManagementDialog
    open
    onOpenChange={open => { if (!open) onClose() }}
    title={removed ? `Delete ${removed.name}?` : pool ? `Edit ${pool.name}` : "Add sandbox pool"}
    footer={<Button type="submit" form="sandbox-pool-form" disabled={busy} variant={removed ? "destructive" : "default"}>
      {removed ? "Delete pool" : "Save"}
    </Button>}
  >
    <form id="sandbox-pool-form" className="management-form" onSubmit={submit}>
      {removed ? <p>Blueprints assigned to this pool will use their default placement. Their image overrides will stay in place.</p> : <>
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

function BlueprintConfigDialog({
  blueprint,
  plugin,
  runtimeBlueprint: initialRuntimeBlueprint,
  poolSettings,
  onClose,
  onPoolConflict,
  onSavePools,
  onSaveRuntime,
  onSaved,
}: {
  blueprint: PoolBlueprintView
  plugin?: SandboxPlugin
  runtimeBlueprint?: BlueprintSettingsView
  poolSettings: SandboxPoolsView
  onClose: () => void
  onPoolConflict: (message?: string) => Promise<void>
  onSavePools: (input: SandboxPoolsConfig & { revision: string | null }) => Promise<SandboxPoolsView>
  onSaveRuntime: (input: RuntimeSettingsInput) => Promise<RuntimeSettingsView>
  onSaved: (message: string) => void
}) {
  const [currentPools, setCurrentPools] = React.useState(poolSettings)
  const [runtimeBlueprint, setRuntimeBlueprint] = React.useState(initialRuntimeBlueprint)
  const existingPoolOverride = currentPools.blueprintOverrides[blueprint.id]
  const [poolId, setPoolId] = React.useState(existingPoolOverride?.poolId ?? "")
  const [imageRef, setImageRef] = React.useState(existingPoolOverride?.imageRef ?? "")

  const initialCpu = runtimeBlueprint?.effective.cpu ?? ""
  const initialCpuRequest = runtimeBlueprint?.effective.cpuRequest ?? ""
  const initialMemory = runtimeBlueprint?.effective.memory ?? ""
  const initialMemoryRequest = runtimeBlueprint?.overrides.memoryRequest ?? ""
  const initialIdleTimeout = runtimeBlueprint ? String(runtimeBlueprint.effective.idleTimeoutSeconds) : ""
  const initialPrepare = runtimeBlueprint ? runtimeBlueprint.effective.prepareCommands.join("\n") : ""

  const [cpu, setCpu] = React.useState(initialCpu)
  const [cpuRequest, setCpuRequest] = React.useState(initialCpuRequest)
  const [memory, setMemory] = React.useState(initialMemory)
  const [memoryRequest, setMemoryRequest] = React.useState(initialMemoryRequest)
  const [idleTimeout, setIdleTimeout] = React.useState(initialIdleTimeout)
  const [prepareText, setPrepareText] = React.useState(initialPrepare)

  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  const hasAnyOverride = Boolean(
    existingPoolOverride?.poolId
    || existingPoolOverride?.imageRef
    || hasBlueprintRuntimeOverride(runtimeBlueprint),
  )

  const placementChanged = (poolId || "") !== (existingPoolOverride?.poolId ?? "")
    || imageRef.trim() !== (existingPoolOverride?.imageRef ?? "")

  function buildRuntimePatch(): BlueprintOverrideInput | undefined {
    if (!runtimeBlueprint) return undefined
    const patch: BlueprintOverrideInput = {}
    const trimmedCpu = cpu.trim()
    const trimmedCpuRequest = cpuRequest.trim()
    const trimmedMemory = memory.trim()
    const trimmedMemoryRequest = memoryRequest.trim()
    const trimmedIdle = idleTimeout.trim()

    const defaultReq = runtimeBlueprint.defaults.cpuRequest ?? ""
    if (trimmedCpu !== initialCpu.trim()) {
      patch.cpu = !trimmedCpu || trimmedCpu === runtimeBlueprint.defaults.cpu ? null : trimmedCpu
      if (trimmedCpuRequest === initialCpuRequest.trim()) {
        if (patch.cpu !== null && trimmedCpuRequest) {
          patch.cpuRequest = trimmedCpuRequest
        } else if (patch.cpu === null && runtimeBlueprint.overrides.cpuRequest !== null && trimmedCpuRequest === defaultReq) {
          patch.cpuRequest = null
        }
      }
    }
    const effectiveCpuOverride = patch.cpu !== undefined ? patch.cpu : runtimeBlueprint.overrides.cpu
    if (trimmedCpuRequest !== initialCpuRequest.trim()) {
      patch.cpuRequest = !trimmedCpuRequest
        ? null
        : (effectiveCpuOverride === null && trimmedCpuRequest === defaultReq ? null : trimmedCpuRequest)
    }
    if (trimmedMemory !== initialMemory.trim()) {
      patch.memory = !trimmedMemory || trimmedMemory === runtimeBlueprint.defaults.memory ? null : trimmedMemory
    }
    if (trimmedMemoryRequest !== initialMemoryRequest.trim()) {
      patch.memoryRequest = trimmedMemoryRequest || null
    } else if (patch.memory !== undefined) {
      // A memory limit edit must not leave a stored request override above the
      // new limit, or the save is rejected server-side.
      const storedRequest = runtimeBlueprint.overrides.memoryRequest
      const newLimit = patch.memory ?? runtimeBlueprint.defaults.memory
      if (storedRequest !== null && memoryRequestExceedsLimit(storedRequest, newLimit)) {
        patch.memoryRequest = newLimit
      }
    }
    if (trimmedIdle !== initialIdleTimeout.trim()) {
      if (!trimmedIdle) {
        patch.idleTimeoutSeconds = null
      } else {
        const parsed = parseInteger(`${blueprint.name} idle timeout`, trimmedIdle, 0)
        patch.idleTimeoutSeconds = parsed === runtimeBlueprint.defaults.idleTimeoutSeconds ? null : parsed
      }
    }
    if (prepareText !== initialPrepare) {
      const commands = prepareText.split("\n").map(line => line.trim()).filter(Boolean)
      const defaultCmds = runtimeBlueprint.defaults.prepareCommands
      const matchesDefault = commands.length === defaultCmds.length && commands.every((cmd, i) => cmd === defaultCmds[i])
      patch.prepareCommands = matchesDefault ? null : commands
    }
    return Object.keys(patch).length > 0 ? patch : undefined
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    setError("")
    setBusy(true)
    try {
      const runtimePatch = buildRuntimePatch()
      const requestUntouched = memoryRequest.trim() === initialMemoryRequest.trim()
      let nextRuntime: RuntimeSettingsView | undefined

      // Save runtime settings first so server-side resource validation errors never partially mutate pool placement.
      if (runtimePatch) {
        nextRuntime = await onSaveRuntime({ blueprints: { [blueprint.id]: runtimePatch } })
        const updatedBp = nextRuntime.blueprints.find(item => item.id === blueprint.id)
        if (updatedBp) {
          setRuntimeBlueprint(updatedBp)
          // An untouched request may have been lowered with the limit. Show the saved
          // value so a retry after a failed placement save does not resend the old one.
          // A value typed while the save was in flight wins over the saved one.
          if (requestUntouched) {
            const submitted = memoryRequest
            setMemoryRequest(current => current === submitted ? (updatedBp.overrides.memoryRequest ?? "") : current)
          }
        }
      }

      if (placementChanged) {
        const blueprintOverrides = { ...currentPools.blueprintOverrides }
        if (imageRef.trim() || poolId) {
          blueprintOverrides[blueprint.id] = {
            imageRef: imageRef.trim() || undefined,
            poolId: poolId || undefined,
          }
        } else {
          delete blueprintOverrides[blueprint.id]
        }
        try {
          const nextPools = await onSavePools({
            pools: currentPools.pools,
            blueprintOverrides,
            revision: currentPools.revision,
          })
          setCurrentPools(nextPools)
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            await onPoolConflict(nextRuntime
              ? "Resource settings were saved, but sandbox pool settings changed while you were editing."
              : undefined)
            return
          }
          if (nextRuntime) {
            throw new Error(`Resource settings were saved, but updating sandbox placement failed: ${errorMessage(err)}`)
          }
          throw err
        }
      }

      onSaved(`Saved configuration for ${blueprint.name}.`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function resetBlueprint() {
    if (busy) return
    setError("")
    setBusy(true)
    try {
      let nextRuntime: RuntimeSettingsView | undefined

      if (hasBlueprintRuntimeOverride(runtimeBlueprint)) {
        nextRuntime = await onSaveRuntime({ blueprints: { [blueprint.id]: null } })
        const updatedBp = nextRuntime.blueprints.find(item => item.id === blueprint.id)
        if (updatedBp) {
          setRuntimeBlueprint(updatedBp)
          setCpu(updatedBp.effective.cpu)
          setCpuRequest(updatedBp.effective.cpuRequest ?? "")
          setMemory(updatedBp.effective.memory)
          setMemoryRequest(updatedBp.overrides.memoryRequest ?? "")
          setIdleTimeout(String(updatedBp.effective.idleTimeoutSeconds))
          setPrepareText(updatedBp.effective.prepareCommands.join("\n"))
        }
      }

      if (existingPoolOverride?.poolId || existingPoolOverride?.imageRef) {
        const blueprintOverrides = { ...currentPools.blueprintOverrides }
        delete blueprintOverrides[blueprint.id]
        try {
          const nextPools = await onSavePools({
            pools: currentPools.pools,
            blueprintOverrides,
            revision: currentPools.revision,
          })
          setCurrentPools(nextPools)
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            await onPoolConflict(nextRuntime
              ? "Resource overrides were reset, but sandbox pool settings changed while you were editing."
              : undefined)
            return
          }
          if (nextRuntime) {
            throw new Error(`Resource overrides were reset, but clearing sandbox placement failed: ${errorMessage(err)}`)
          }
          throw err
        }
      }

      onSaved(`Reset ${blueprint.name} to inherited defaults.`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const pendingMemoryLimit = memory.trim() || runtimeBlueprint?.defaults.memory || ""
  const memoryEditClampsStoredRequest = Boolean(
    runtimeBlueprint
    && runtimeBlueprint.overrides.memoryRequest !== null
    && memoryRequest.trim() === initialMemoryRequest.trim()
    && memoryRequestExceedsLimit(runtimeBlueprint.overrides.memoryRequest, pendingMemoryLimit),
  )

  return <ManagementDialog
    open
    wide={Boolean(runtimeBlueprint)}
    onOpenChange={open => { if (!open && !busy) onClose() }}
    title={`Configure ${blueprint.name}`}
    description={`Blueprint ID: ${blueprint.id}. Leave fields blank or reset to inherit defaults.`}
    footer={<>
      {hasAnyOverride && <Button type="button" variant="outline" disabled={busy} onClick={() => void resetBlueprint()}>
        Reset to defaults
      </Button>}
      <Button type="submit" form="blueprint-config-form" disabled={busy}>Save</Button>
    </>}
  >
    <form id="blueprint-config-form" className="management-form" onSubmit={submit}>
      {error && <ErrorNotice>{error}</ErrorNotice>}

      {!currentPools.azure && <div className="settings-subsection">
        <h4>Placement &amp; image</h4>
        <div className="settings-grid-2">
          <Field
            label="Sandbox pool"
            hint={fieldHint(
              Boolean(existingPoolOverride?.poolId),
              existingPoolOverride?.poolId
                ? "Blueprint default"
                : (blueprint.nodePool ? `Node pool ${blueprint.nodePool}` : "Cluster default"),
            )}
          >
            <Select value={poolId} onChange={event => setPoolId(event.target.value)}>
              <option value="">Use default placement</option>
              {currentPools.pools.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field
            label="Runner image override"
            hint={fieldHint(Boolean(existingPoolOverride?.imageRef), blueprint.defaultImageRef, "Leave blank to inherit")}
          >
            <input value={imageRef} placeholder={blueprint.defaultImageRef} onChange={event => setImageRef(event.target.value)} />
          </Field>
        </div>
      </div>}

      {runtimeBlueprint ? <div className="settings-subsection">
        <h4>Resources, timeout &amp; prepare commands</h4>
        <div className="settings-grid-2">
          <Field
            label="CPU limit (e.g. 2 or 1500m)"
            hint={fieldHint(runtimeBlueprint.overrides.cpu !== null, runtimeBlueprint.defaults.cpu)}
          >
            <input className="management-input" value={cpu} placeholder={runtimeBlueprint.defaults.cpu}
              onChange={e => setCpu(e.target.value)} />
          </Field>
          {!currentPools.azure && <Field
            label="CPU request (optional, e.g. 500m)"
            hint={
              (cpu.trim() !== "" && cpu.trim() !== runtimeBlueprint.defaults.cpu) || (cpu.trim() === initialCpu.trim() && runtimeBlueprint.overrides.cpu !== null)
                ? (runtimeBlueprint.overrides.cpuRequest !== null
                  ? "Overridden · Blank omits request while CPU limit is overridden"
                  : "Unset while CPU limit is overridden")
                : fieldHint(runtimeBlueprint.overrides.cpuRequest !== null, runtimeBlueprint.defaults.cpuRequest ?? "none")
            }
          >
            <input
              className="management-input"
              value={cpuRequest}
              placeholder={
                (cpu.trim() !== "" && cpu.trim() !== runtimeBlueprint.defaults.cpu) || (cpu.trim() === initialCpu.trim() && runtimeBlueprint.overrides.cpu !== null)
                  ? "Optional (blank omits request)"
                  : "Default (leave blank to inherit)"
              }
              onChange={e => setCpuRequest(e.target.value)}
            />
          </Field>}
          <Field
            label="Memory limit (e.g. 4Gi)"
            hint={fieldHint(runtimeBlueprint.overrides.memory !== null, runtimeBlueprint.defaults.memory)}
          >
            <input className="management-input" value={memory} placeholder={runtimeBlueprint.defaults.memory}
              onChange={e => setMemory(e.target.value)} />
          </Field>
          {!currentPools.azure && <Field
            label="Memory request (optional, e.g. 4Gi)"
            hint={memoryEditClampsStoredRequest
              ? `Overridden · Saving lowers this request to the ${pendingMemoryLimit} memory limit`
              : runtimeBlueprint.overrides.memoryRequest != null
                ? fieldHint(true, runtimeBlueprint.defaults.memoryRequest ?? "memory limit")
                : `Currently inherited: ${runtimeBlueprint.effective.memoryRequest ?? runtimeBlueprint.effective.memory}`}
          >
            <input className="management-input" value={memoryRequest} placeholder="Leave blank to inherit"
              onChange={e => setMemoryRequest(e.target.value)} />
          </Field>}
          <Field
            label="Idle timeout (seconds, 0 = release after turn)"
            hint={fieldHint(runtimeBlueprint.overrides.idleTimeoutSeconds !== null, `${runtimeBlueprint.defaults.idleTimeoutSeconds}s`)}
          >
            <input className="management-input" type="number" min={0} value={idleTimeout}
              placeholder={String(runtimeBlueprint.defaults.idleTimeoutSeconds)}
              onChange={e => setIdleTimeout(e.target.value)} />
          </Field>
        </div>
        <Field
          label="Prepare commands (one shell command per line)"
          hint={fieldHint(
            runtimeBlueprint.overrides.prepareCommands !== null,
            runtimeBlueprint.defaults.prepareCommands.length ? `${runtimeBlueprint.defaults.prepareCommands.length} command(s)` : "none",
          )}
        >
          <textarea className="management-input" rows={3} value={prepareText} placeholder="npm ci"
            onChange={e => setPrepareText(e.target.value)} />
        </Field>
      </div> : plugin && <div className="settings-subsection">
        <h4>Template defaults</h4>
        <p className="management-muted">
          Inherited from {plugin.source === "builtin" ? "maintained template" : "plugin manifest"}:
          {" "}CPU {plugin.resources.cpuLimit}{plugin.resources.cpuRequest ? ` (req ${plugin.resources.cpuRequest})` : ""}
          {" · "}RAM {plugin.resources.memoryLimit}
          {" · "}{cleanupLabel(plugin)} ({plugin.lifecycle.idleTimeoutSeconds}s)
        </p>
      </div>}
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
  const [extendsId, setExtendsId] = React.useState(() => templates[0]?.id ?? "")
  const [imageRef, setImageRef] = React.useState("")
  const [runAsRoot, setRunAsRoot] = React.useState(false)
  const [allowSudo, setAllowSudo] = React.useState(false)
  const [cleanupMode, setCleanupMode] = React.useState<"idle_timeout" | "after_turn">("after_turn")
  const [runtimeClassName, setRuntimeClassName] = React.useState("")
  const [nodePool, setNodePool] = React.useState("")
  const [egress, setEgress] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    if (!templates.some(t => t.id === extendsId)) {
      setExtendsId(templates[0]?.id ?? "")
    }
  }, [templates, extendsId])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!id.trim() || !name.trim() || !extendsId || busy) return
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
    footer={<Button type="submit" form="create-sandbox-plugin" disabled={busy || !id.trim() || !name.trim() || !extendsId}>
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
        <Select value={extendsId} onChange={e => setExtendsId(e.target.value)}>
          {templates.map(t => <option key={t.id} value={t.id}>{t.name} ({t.id})</option>)}
        </Select>
      </Field>
      <Field label="Custom container image (optional)" hint="Leave blank to inherit the base template image.">
        <input placeholder="ghcr.io/my-org/moyai-sandbox-java:1.0.0" value={imageRef} onChange={e => setImageRef(e.target.value)} />
      </Field>
      <Field label="Cleanup policy">
        <Select value={cleanupMode} onChange={e => setCleanupMode(e.target.value as "idle_timeout" | "after_turn")}>
          <option value="after_turn">Delete pod after each turn (checkpoint /workspace)</option>
          <option value="idle_timeout">Keep warm until idle timeout</option>
        </Select>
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
