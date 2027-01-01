import { z } from "zod"
import {
  InstalledMoyaiPluginSchema,
  MOYAI_SDK_VERSION,
  satisfiesVersionRange,
  type InstallMoyaiPluginInput,
  type InstalledMoyaiPlugin,
} from "@moyai/shared"
import type { Store } from "../db/store.js"
import { GitPluginLoader, type LoadedGitMoyaiPlugin } from "./git-plugin-loader.js"

export const MOYAI_PLUGINS_SETTING_KEY = "moyai_plugins"

/** One repository can be written with or without a trailing slash or `.git`. */
function repoKey(repoUrl: string): string {
  return repoUrl.replace(/\/+$/, "").replace(/\.git$/, "")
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

export interface PluginHostOptions {
  sdkVersion?: string
  loader?: GitPluginLoader
  /**
   * Says whether a plugin may come from this repository. The default refuses every repository, so
   * server plugins stay off until the operator allows a source.
   */
  allowSource?: (repoUrl: string) => boolean
}

/** Keeps the list of Moyai plugins an admin installed. The list is empty until one is installed. */
export class PluginHost {
  private readonly sdkVersion: string
  private readonly loader: GitPluginLoader
  private readonly allowSource: (repoUrl: string) => boolean

  constructor(private readonly store: Store, options: PluginHostOptions = {}) {
    this.sdkVersion = options.sdkVersion ?? MOYAI_SDK_VERSION
    // An allowed source must not be able to hand the fetch on to another repository.
    this.loader = options.loader ?? new GitPluginLoader({ env: pluginGitEnv() })
    this.allowSource = options.allowSource ?? (() => false)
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
