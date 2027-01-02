import { rm } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import {
  InstalledMoyaiPluginSchema,
  MOYAI_SDK_VERSION,
  satisfiesVersionRange,
  type InstallMoyaiPluginInput,
  type InstalledMoyaiPlugin,
  type MoyaiPluginLoadReport,
  type MoyaiPluginManifest,
} from "@moyai/shared"
import type { Store } from "../db/store.js"
import { GitPluginLoader, type LoadedGitMoyaiPlugin } from "./git-plugin-loader.js"

export const MOYAI_PLUGINS_SETTING_KEY = "moyai_plugins"
const SETUP_TIMEOUT_MS = 10_000

/**
 * What one plugin's setup function is called with. `commit` runs only when setup finished without
 * an error, so an API that holds registrations back until then leaves nothing behind for a plugin
 * that fails halfway.
 */
export interface MoyaiPluginApiScope {
  api: unknown
  commit?: () => void | Promise<void>
}

// A plugin can throw anything, including a value or an Error message that cannot be turned into text.
function errorMessage(error: unknown): string {
  try {
    const text: unknown = error instanceof Error ? error.message : error
    return typeof text === "string" ? text : String(text)
  } catch {
    return "The plugin threw a value that cannot be shown."
  }
}

/** One repository can be written with or without a trailing slash or `.git`. */
function repoKey(repoUrl: string): string {
  // Walked by hand, not with a pattern: `/\/+$/` backtracks on a long run of slashes that is not at the end, and
  // the URL comes from an admin's request.
  let end = repoUrl.length
  while (end > 0 && repoUrl[end - 1] === "/") end--
  const trimmed = repoUrl.slice(0, end)
  return trimmed.endsWith(".git") ? trimmed.slice(0, -".git".length) : trimmed
}

/**
 * Git settings for fetching plugin code: a source that redirects is refused, not followed. The
 * setting is added after any `GIT_CONFIG_*` entries the server already runs with, so those are kept.
 */
export function pluginGitEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10)
  const index = Number.isInteger(existing) && existing > 0 ? existing : 0
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: "http.followRedirects",
    [`GIT_CONFIG_VALUE_${index}`]: "false",
  }
}

// `revision` goes up on every install and removal and is kept when the list empties, so a change made
// while an install was fetching is always seen, including an install that was removed again.
const InstalledPluginsSchema = z.object({ plugins: z.array(InstalledMoyaiPluginSchema), revision: z.number().int().nonnegative().default(0) })

export interface PluginRegistryOptions {
  sdkVersion?: string
  loader?: GitPluginLoader
  /**
   * Says whether a plugin may come from this repository. The default refuses every repository, so
   * server plugins stay off until the operator allows a source.
   */
  allowSource?: (repoUrl: string) => boolean
  /** Builds the API for one plugin. Defaults to an empty object until the server has an API to give. */
  apiFor?: (plugin: InstalledMoyaiPlugin) => MoyaiPluginApiScope
  setupTimeoutMs?: number
  log?: (message: string) => void
}

/** A plugin this process loaded: the install record it loaded, the manifest at that commit, and its folder on disk. */
export interface LoadedMoyaiPlugin {
  plugin: InstalledMoyaiPlugin
  manifest: MoyaiPluginManifest
  /** Links resolved, inside the checkout. Null if the checkout was not kept. */
  dir: string | null
}

/**
 * The record of Moyai plugins an admin installed from Git, and the loader for them. Nothing is
 * fetched or imported until one is installed. A plugin that fails at any step is skipped and reported.
 *
 * The registry does not run plugins. It fetches each one, checks it, and calls its setup with the
 * API that `apiFor` returns; the server points that at the plugin host (`plugins/host.ts`), which
 * is the one place plugins register and run.
 */
export class PluginRegistry {
  private readonly sdkVersion: string
  private readonly loader: GitPluginLoader
  private readonly allowSource: (repoUrl: string) => boolean
  private readonly apiFor: (plugin: InstalledMoyaiPlugin) => MoyaiPluginApiScope
  private readonly setupTimeoutMs: number
  private readonly log: (message: string) => void
  private readonly reports = new Map<string, MoyaiPluginLoadReport>()
  private readonly checkouts: string[] = []
  private records: readonly InstalledMoyaiPlugin[] = []
  private readonly loadedPlugins = new Map<string, LoadedMoyaiPlugin>()
  private loading: Promise<unknown> | undefined

  constructor(private readonly store: Store, options: PluginRegistryOptions = {}) {
    this.sdkVersion = options.sdkVersion ?? MOYAI_SDK_VERSION
    // An allowed source must not be able to hand the fetch on to another repository.
    this.loader = options.loader ?? new GitPluginLoader({ env: pluginGitEnv() })
    this.allowSource = options.allowSource ?? (() => false)
    this.apiFor = options.apiFor ?? (() => ({ api: Object.freeze({}) }))
    this.setupTimeoutMs = options.setupTimeoutMs ?? SETUP_TIMEOUT_MS
    this.log = options.log ?? (message => console.warn(message))
  }

  /** What happened when this process loaded the plugin, or null if it has not tried. */
  report(id: string): MoyaiPluginLoadReport | null {
    return this.reports.get(id) ?? null
  }

  /** The installed records this process loaded from, so a report is matched to the record it describes. */
  loaded(): readonly InstalledMoyaiPlugin[] {
    return this.records
  }

  /** The plugin as this process loaded it, or null if it was skipped or not tried. */
  loadedPlugin(id: string): LoadedMoyaiPlugin | null {
    return this.loadedPlugins.get(id) ?? null
  }

  /**
   * The plugin as this process loaded it, but only while that exact install is still the one on record. A plugin
   * removed and installed again, even at the same commit, is a new install that this process has not loaded.
   */
  async loadedIfInstalled(id: string): Promise<LoadedMoyaiPlugin | null> {
    const loaded = this.loadedPlugin(id)
    if (!loaded) return null
    const { plugin } = loaded
    const installed = (await this.list()).find(record => record.id === id)
    return installed && installed.repoUrl === plugin.repoUrl && installed.subpath === plugin.subpath
      && installed.commitSha === plugin.commitSha && installed.installedAt === plugin.installedAt ? loaded : null
  }

  async list(): Promise<InstalledMoyaiPlugin[]> {
    return (await this.readState(this.store)).plugins
  }

  /** Checks the plugin and pins its commit. It does not run the plugin's code. */
  async install(input: InstallMoyaiPluginInput, actorId: string): Promise<InstalledMoyaiPlugin> {
    // Checked before anything is fetched: an admin of the app must not be able to pick where server code comes from.
    if (!this.allowSource(input.repoUrl)) {
      throw Object.assign(
        new Error("This server does not allow plugins from that repository. The operator sets the allowed plugin sources."),
        { statusCode: 403 },
      )
    }
    const before = (await this.readState(this.store)).revision
    const loaded = await this.loader.loadMoyaiPlugin(input)
    // The loader can rewrite the URL it was given. The one that is stored and fetched at start is checked too.
    if (!this.allowSource(loaded.repoUrl)) {
      throw Object.assign(new Error("This server does not allow plugins from that repository."), { statusCode: 403 })
    }
    this.requireSdk(loaded)
    // The loader can only fetch a pin back by a 40-character commit ID, so a pin it could never load is refused here.
    if (!/^[0-9a-f]{40}$/.test(loaded.commitSha)) {
      throw Object.assign(new Error("Plugins can only be installed from repositories with 40-character (SHA-1) commit IDs."), { statusCode: 400 })
    }
    return this.store.withSettingLock(MOYAI_PLUGINS_SETTING_KEY, async tx => {
      const { plugins, revision } = await this.readState(tx)
      const index = plugins.findIndex(plugin => plugin.id === loaded.manifest.id)
      const existing = index >= 0 ? plugins[index] : undefined
      if (existing && repoKey(existing.repoUrl) !== repoKey(loaded.repoUrl)) {
        throw Object.assign(
          new Error(`Plugin '${existing.id}' is already installed from ${existing.repoUrl}. Remove it before installing another plugin with the same ID.`),
          { statusCode: 409 },
        )
      }
      // The fetch ran outside the lock. If anything was installed or removed meanwhile, that change wins.
      if (revision !== before) {
        throw Object.assign(new Error(`The installed plugins changed while '${loaded.manifest.id}' was being installed. Try again.`), { statusCode: 409 })
      }
      const now = new Date().toISOString()
      const plugin: InstalledMoyaiPlugin = {
        id: loaded.manifest.id,
        name: loaded.manifest.name,
        description: loaded.manifest.description,
        version: loaded.manifest.version,
        sdk: loaded.manifest.sdk,
        // A reinstall keeps the spelling the plugin was first installed with.
        repoUrl: existing?.repoUrl ?? loaded.repoUrl,
        gitRef: loaded.gitRef,
        subpath: loaded.subpath,
        commitSha: loaded.commitSha,
        installedBy: actorId,
        installedAt: existing?.installedAt ?? now,
        updatedAt: now,
      }
      if (existing) plugins[index] = plugin
      else plugins.push(plugin)
      await tx.putSetting(MOYAI_PLUGINS_SETTING_KEY, { plugins, revision: revision + 1 })
      return plugin
    })
  }

  /** Removes the plugin and returns its record, or null when it was not installed. */
  async remove(id: string): Promise<InstalledMoyaiPlugin | null> {
    return this.store.withSettingLock(MOYAI_PLUGINS_SETTING_KEY, async tx => {
      const { plugins, revision } = await this.readState(tx)
      const removed = plugins.find(plugin => plugin.id === id)
      if (!removed) return null
      const remaining = plugins.filter(plugin => plugin !== removed)
      await tx.putSetting(MOYAI_PLUGINS_SETTING_KEY, { plugins: remaining, revision: revision + 1 })
      return removed
    })
  }

  /** Loads every installed plugin once, at server start. Never throws. */
  loadAll(): Promise<MoyaiPluginLoadReport[]> {
    const loading = this.load()
    this.loading = loading
    return loading
  }

  private async load(): Promise<MoyaiPluginLoadReport[]> {
    let installed: InstalledMoyaiPlugin[]
    try {
      installed = await this.list()
    } catch (error) {
      this.log(`Could not read installed Moyai plugins, so none were loaded: ${errorMessage(error)}`)
      return []
    }
    this.records = installed
    const fetched = await Promise.all(installed.map(plugin =>
      // A source the operator has since removed is not fetched again.
      !this.allowSource(plugin.repoUrl)
        ? { error: new Error(`This server no longer allows plugins from ${plugin.repoUrl}.`) }
        : this.loader.loadMoyaiPlugin(
        { repoUrl: plugin.repoUrl, gitRef: plugin.commitSha, subpath: plugin.subpath },
        { keep: true },
      ).then(loaded => ({ loaded }), (error: unknown) => ({ error })),
    ))
    const reports: MoyaiPluginLoadReport[] = []
    // Fetching runs in parallel; setup runs one at a time, in install order.
    for (const [index, plugin] of installed.entries()) {
      const result = fetched[index]!
      if ("loaded" in result && result.loaded.checkoutDir) this.checkouts.push(result.loaded.checkoutDir)
      let report: MoyaiPluginLoadReport
      try {
        if ("error" in result) throw result.error
        await this.activate(plugin, result.loaded)
        this.loadedPlugins.set(plugin.id, { plugin, manifest: result.loaded.manifest, dir: result.loaded.pluginDir })
        report = { id: plugin.id, status: "loaded", commitSha: plugin.commitSha }
      } catch (error) {
        report = { id: plugin.id, status: "failed", commitSha: plugin.commitSha, error: errorMessage(error) }
        this.log(`Moyai plugin '${plugin.id}' was skipped: ${report.error}`)
      }
      this.reports.set(plugin.id, report)
      reports.push(report)
    }
    return reports
  }

  /** Removes the checkouts loadAll kept on disk. Waits for a load that is still running, so none is left behind. */
  async close(): Promise<void> {
    await this.loading
    await Promise.all(this.checkouts.splice(0).map(dir => rm(dir, { recursive: true, force: true }).catch(() => {})))
  }

  private async activate(plugin: InstalledMoyaiPlugin, loaded: LoadedGitMoyaiPlugin): Promise<void> {
    if (loaded.commitSha !== plugin.commitSha) {
      throw new Error(`The repository returned commit ${loaded.commitSha}, not the installed commit ${plugin.commitSha}.`)
    }
    if (loaded.manifest.id !== plugin.id) {
      throw new Error(`moyai-plugin.yaml has id '${loaded.manifest.id}', not '${plugin.id}'.`)
    }
    this.requireSdk(loaded)
    const scope = this.apiFor(plugin)
    // One deadline covers the import and the setup call: an entry that waits forever at module scope is skipped too.
    let expired = false
    const start = async (): Promise<void> => {
      const module = await import(pathToFileURL(loaded.entryPath!).href) as { default?: unknown }
      // An import that finishes after the deadline belongs to a plugin already reported as skipped: its setup must not run.
      if (expired) return
      const setup = module.default
      if (typeof setup !== "function") {
        throw new Error(`${loaded.manifest.entry} must default-export a setup function.`)
      }
      await (setup as (api: unknown) => unknown)(scope.api)
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        start(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            expired = true
            reject(new Error(`Import and setup did not finish within ${this.setupTimeoutMs} ms.`))
          }, this.setupTimeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    await scope.commit?.()
  }

  private async readState(store: Store): Promise<z.infer<typeof InstalledPluginsSchema>> {
    const stored = await store.getSetting(MOYAI_PLUGINS_SETTING_KEY)
    return stored ? InstalledPluginsSchema.parse(stored.value) : { plugins: [], revision: 0 }
  }

  private requireSdk(loaded: LoadedGitMoyaiPlugin): void {
    if (!satisfiesVersionRange(this.sdkVersion, loaded.manifest.sdk)) {
      throw Object.assign(
        new Error(`Plugin '${loaded.manifest.id}' needs Moyai SDK ${loaded.manifest.sdk}, but this server is ${this.sdkVersion}.`),
        { statusCode: 400 },
      )
    }
  }
}
