import { randomUUID } from "node:crypto"
import {
  DEFAULT_BLUEPRINTS,
  DEFAULT_SANDBOX_PLUGINS,
  SandboxPluginSchema,
  normalizePluginSecurity,
  resolveSandboxPluginManifest,
  sandboxPluginToBlueprint,
  type Blueprint,
  type CreateSandboxPluginInput,
  type InstallGitSandboxPluginInput,
  type SandboxPlugin,
  type UpdateSandboxPluginInput,
} from "@moyai/shared"
import type { Store } from "../db/store.js"
import { GitPluginLoader } from "./git-plugin-loader.js"
import { readSandboxPoolsConfig, SANDBOX_POOLS_CONFIG_KEY } from "./sandbox-pools.js"

export interface SandboxListFilter {
  teamId?: string | null
  includeDisabled?: boolean
}

export interface SandboxAccessFilter {
  teamId?: string | null
  isAdmin?: boolean
  includeDisabled?: boolean
}

const DEFAULT_REFRESH_TTL_MS = 5_000

export class SandboxRegistry {
  private readonly builtins = new Map<string, SandboxPlugin>()
  private readonly custom = new Map<string, SandboxPlugin>()
  private readonly reservedIds = new Set<string>(DEFAULT_BLUEPRINTS.map(bp => bp.id))
  private lastLoadedAt = 0
  private inflightLoad: Promise<void> | null = null

  constructor(
    private readonly store: Store,
    private readonly gitLoader = new GitPluginLoader(),
    builtins: readonly SandboxPlugin[] = DEFAULT_SANDBOX_PLUGINS,
    private readonly refreshTtlMs = DEFAULT_REFRESH_TTL_MS,
  ) {
    for (const plugin of builtins) {
      this.builtins.set(plugin.id, plugin)
    }
  }

  async load(): Promise<void> {
    if (this.inflightLoad) return this.inflightLoad
    this.inflightLoad = (async () => {
      const stored = await this.store.listSandboxPlugins()
      this.custom.clear()
      for (const plugin of stored) {
        if (!this.builtins.has(plugin.id) && !this.reservedIds.has(plugin.id)) {
          this.custom.set(plugin.id, plugin)
        }
      }
      for (const [id, plugin] of this.custom) {
        if (plugin.inheritsDefaultImage === undefined && this.inheritsDefaultImage(plugin)) {
          this.custom.set(id, { ...plugin, inheritsDefaultImage: true })
        }
      }
      this.lastLoadedAt = Date.now()
    })().finally(() => {
      this.inflightLoad = null
    })
    return this.inflightLoad
  }

  async refreshIfStale(): Promise<void> {
    if (Date.now() - this.lastLoadedAt >= this.refreshTtlMs) {
      try {
        await this.load()
      } catch (error) {
        console.warn(`Could not refresh sandbox plugins: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  canUse(plugin: SandboxPlugin, access?: SandboxAccessFilter): boolean {
    if (!access?.includeDisabled && !plugin.enabled) return false
    if (!access?.isAdmin && access?.teamId !== undefined && plugin.allowedTeamIds && plugin.allowedTeamIds.length > 0) {
      return access.teamId !== null && plugin.allowedTeamIds.includes(access.teamId)
    }
    return true
  }

  list(filter: SandboxListFilter = {}): SandboxPlugin[] {
    const all = [...this.builtins.values(), ...this.custom.values()]
    return all.filter(plugin => this.canUse(plugin, filter))
  }

  get(id: string): SandboxPlugin | undefined {
    return this.custom.get(id) ?? this.builtins.get(id)
  }

  getBlueprint(id: string, access?: SandboxAccessFilter): Blueprint | undefined {
    const plugin = this.get(id)
    if (!plugin) return undefined
    if (access && !this.canUse(plugin, access)) return undefined
    return sandboxPluginToBlueprint(plugin)
  }

  listBlueprints(filter: SandboxListFilter = {}): Blueprint[] {
    return this.list(filter).map(sandboxPluginToBlueprint)
  }

  async create(input: CreateSandboxPluginInput, actorId: string): Promise<SandboxPlugin> {
    await this.load()
    if (this.builtins.has(input.id) || this.reservedIds.has(input.id)) {
      throw Object.assign(new Error(`'${input.id}' is a reserved built-in sandbox ID. Choose a different ID.`), {
        statusCode: 409,
      })
    }
    if (this.custom.has(input.id)) {
      throw Object.assign(new Error(`Sandbox plugin '${input.id}' already exists.`), { statusCode: 409 })
    }
    const base = input.extendsTemplateId ? this.requireTemplate(input.extendsTemplateId) : undefined
    const imageRef = input.imageRef ?? base?.imageRef
    if (!imageRef) {
      throw Object.assign(new Error("Provide an imageRef or choose a template to extend."), { statusCode: 400 })
    }
    const now = new Date().toISOString()
    const plugin = SandboxPluginSchema.parse({
      id: input.id,
      name: input.name,
      description: input.description || base?.description || "",
      version: input.version,
      source: "custom",
      extendsTemplateId: base?.id ?? null,
      repoUrl: null,
      gitRef: null,
      subpath: null,
      commitSha: null,
      readme: null,
      enabled: input.enabled,
      allowedTeamIds: input.allowedTeamIds ?? null,
      imageRef,
      inheritsDefaultImage: input.imageRef === undefined && (base?.source === "builtin" || base?.inheritsDefaultImage === true),
      imagePullSecret: input.imagePullSecret !== undefined ? input.imagePullSecret : (base?.imagePullSecret ?? null),
      entrypoint: input.entrypoint ?? base?.entrypoint,
      computerUseEnabled: input.computerUseEnabled ?? base?.computerUseEnabled ?? false,
      runtimeProfile: input.runtimeProfile ?? base?.runtimeProfile ?? "portable",
      resources: { ...(base?.resources ?? {}), ...(input.resources ?? {}) },
      security: normalizePluginSecurity(base?.security, input.security),
      placement: {
        ...(base?.placement ?? {}),
        ...(input.placement ?? {}),
        nodeSelector: { ...(base?.placement.nodeSelector ?? {}), ...(input.placement?.nodeSelector ?? {}) },
        tolerations: input.placement?.tolerations ?? base?.placement.tolerations ?? [],
      },
      network: {
        ...(base?.network ?? {}),
        ...(input.network ?? {}),
        egressAllowlist: input.network?.egressAllowlist ?? base?.network.egressAllowlist ?? [],
      },
      lifecycle: { ...(base?.lifecycle ?? {}), ...(input.lifecycle ?? {}) },
      prepareCommands: input.prepareCommands ?? base?.prepareCommands ?? [],
      env: { ...(base?.env ?? {}), ...(input.env ?? {}) },
      installedBy: actorId,
      createdAt: now,
      updatedAt: now,
    })
    const saved = await this.store.upsertSandboxPlugin(plugin)
    this.custom.set(saved.id, saved)
    return saved
  }

  async update(id: string, patch: UpdateSandboxPluginInput): Promise<SandboxPlugin> {
    await this.load()
    if (this.builtins.has(id)) {
      throw Object.assign(new Error("Built-in templates cannot be edited directly. Clone one into a custom sandbox plugin."), {
        statusCode: 400,
      })
    }
    const existing = this.custom.get(id)
    if (!existing) {
      throw Object.assign(new Error(`Sandbox plugin '${id}' not found.`), { statusCode: 404 })
    }
    const next = SandboxPluginSchema.parse({
      ...existing,
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.description !== undefined && { description: patch.description }),
      ...(patch.version !== undefined && { version: patch.version }),
      ...(patch.imageRef !== undefined && { imageRef: patch.imageRef, inheritsDefaultImage: false }),
      ...(patch.imagePullSecret !== undefined && { imagePullSecret: patch.imagePullSecret }),
      ...(patch.entrypoint !== undefined && { entrypoint: patch.entrypoint }),
      ...(patch.computerUseEnabled !== undefined && { computerUseEnabled: patch.computerUseEnabled }),
      ...(patch.runtimeProfile !== undefined && { runtimeProfile: patch.runtimeProfile }),
      ...(patch.allowedTeamIds !== undefined && { allowedTeamIds: patch.allowedTeamIds }),
      ...(patch.enabled !== undefined && { enabled: patch.enabled }),
      ...(patch.prepareCommands !== undefined && { prepareCommands: patch.prepareCommands }),
      ...(patch.env !== undefined && { env: patch.env }),
      resources: { ...existing.resources, ...(patch.resources ?? {}) },
      security: normalizePluginSecurity(existing.security, patch.security),
      placement: {
        ...existing.placement,
        ...(patch.placement ?? {}),
        nodeSelector: patch.placement?.nodeSelector ?? existing.placement.nodeSelector,
        tolerations: patch.placement?.tolerations ?? existing.placement.tolerations,
      },
      network: {
        ...existing.network,
        ...(patch.network ?? {}),
        egressAllowlist: patch.network?.egressAllowlist ?? existing.network.egressAllowlist,
      },
      lifecycle: { ...existing.lifecycle, ...(patch.lifecycle ?? {}) },
      updatedAt: new Date().toISOString(),
    })
    const saved = await this.store.upsertSandboxPlugin(next)
    this.custom.set(saved.id, saved)
    return saved
  }

  async installFromGit(input: InstallGitSandboxPluginInput, actorId: string): Promise<SandboxPlugin> {
    await this.load()
    const loaded = await this.gitLoader.load({
      repoUrl: input.repoUrl,
      gitRef: input.gitRef,
      subpath: input.subpath,
    })
    const id = input.id ?? loaded.manifest.id
    if (this.builtins.has(id) || this.reservedIds.has(id)) {
      throw Object.assign(new Error(`'${id}' is a reserved built-in sandbox ID. Pass an override 'id' to install this plugin.`), {
        statusCode: 409,
      })
    }
    const base = loaded.manifest.extends ? this.requireTemplate(loaded.manifest.extends) : undefined
    const manifest = {
      ...loaded.manifest,
      id,
      ...(input.name && { name: input.name }),
      ...(input.imageRef && { image: input.imageRef }),
      ...(input.resources && { resources: { ...loaded.manifest.resources, ...input.resources } }),
      ...(input.security && { security: { ...loaded.manifest.security, ...input.security } }),
      ...(input.placement && {
        placement: {
          ...loaded.manifest.placement,
          ...input.placement,
          nodeSelector: { ...(loaded.manifest.placement?.nodeSelector ?? {}), ...(input.placement.nodeSelector ?? {}) },
        },
      }),
      ...(input.network && { network: { ...loaded.manifest.network, ...input.network } }),
      ...(input.lifecycle && { lifecycle: { ...loaded.manifest.lifecycle, ...input.lifecycle } }),
    }
    const existing = (await this.store.getSandboxPlugin(id)) ?? this.custom.get(id)
    const now = new Date().toISOString()
    const resolved = resolveSandboxPluginManifest(manifest, base, {
      source: "custom",
      repoUrl: loaded.repoUrl,
      gitRef: loaded.gitRef,
      subpath: loaded.subpath,
      commitSha: loaded.commitSha,
      readme: loaded.readme,
      allowedTeamIds: input.allowedTeamIds !== undefined ? input.allowedTeamIds : (existing?.allowedTeamIds ?? null),
      installedBy: actorId,
      now,
    })
    const plugin = existing ? { ...resolved, createdAt: existing.createdAt, enabled: existing.enabled } : resolved
    const saved = await this.store.upsertSandboxPlugin(plugin)
    this.custom.set(saved.id, saved)
    return saved
  }

  /** Re-reads every enabled Git-installed plugin, so a branch that moves (a new image tag) is picked up without an admin. */
  async syncAllFromGit(): Promise<string[]> {
    await this.load()
    const failed: string[] = []
    for (const plugin of [...this.custom.values()]) {
      if (!plugin.autoSync || !plugin.enabled || !plugin.repoUrl) continue
      await this.syncFromGit(plugin.id, plugin.installedBy ?? "system").catch(() => failed.push(plugin.id))
    }
    return failed
  }

  async syncFromGit(id: string, actorId: string): Promise<SandboxPlugin> {
    await this.load()
    const existing = this.custom.get(id)
    if (!existing) {
      throw Object.assign(new Error(`Sandbox plugin '${id}' not found.`), { statusCode: 404 })
    }
    if (!existing.repoUrl) {
      throw Object.assign(new Error(`Sandbox plugin '${id}' was not installed from a Git repository.`), { statusCode: 400 })
    }
    return this.installFromGit({
      repoUrl: existing.repoUrl,
      gitRef: existing.gitRef ?? undefined,
      subpath: existing.subpath ?? undefined,
      id: existing.id,
      allowedTeamIds: existing.allowedTeamIds,
    }, actorId)
  }

  async delete(id: string, options: { force?: boolean } = {}): Promise<boolean> {
    await this.load()
    if (this.builtins.has(id)) {
      throw Object.assign(new Error("Built-in sandbox templates cannot be deleted."), { statusCode: 400 })
    }
    if (!this.custom.has(id)) return false
    if (!options.force) {
      const bots = await this.store.listBots()
      const referencing = bots.filter(bot => bot.blueprintId === id)
      if (referencing.length > 0) {
        throw Object.assign(
          new Error(`Sandbox plugin '${id}' is used by ${referencing.length} bot(s): ${referencing.map(b => b.name).join(", ")}.`),
          { statusCode: 409 },
        )
      }
    }
    const deleted = await this.store.withSettingLock(SANDBOX_POOLS_CONFIG_KEY, async tx => {
      const settings = await readSandboxPoolsConfig(tx)
      if (!await tx.deleteSandboxPlugin(id)) return false
      delete settings.blueprintOverrides[id]
      await tx.putSetting(SANDBOX_POOLS_CONFIG_KEY, { ...settings, revision: randomUUID() })
      return true
    })
    if (deleted) this.custom.delete(id)
    return deleted
  }

  private inheritsDefaultImage(plugin: SandboxPlugin): boolean {
    const visited = new Set<string>()
    let current = plugin
    while (!visited.has(current.id)) {
      if (current.source === "builtin") return true
      if (current.inheritsDefaultImage !== undefined) return current.inheritsDefaultImage
      visited.add(current.id)
      const parent = current.extendsTemplateId ? this.get(current.extendsTemplateId) : undefined
      if (!parent || current.imageRef !== parent.imageRef) return false
      current = parent
    }
    return false
  }

  private requireTemplate(id: string): SandboxPlugin {
    const template = this.get(id)
    if (!template) {
      throw Object.assign(new Error(`Unknown sandbox template '${id}'.`), { statusCode: 400 })
    }
    return template
  }
}
