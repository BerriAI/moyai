import { z } from "zod"
import type { InstalledMoyaiPlugin } from "@moyai/shared"
import type { Store } from "../db/store.js"

export const MOYAI_PLUGIN_GRANTS_SETTING_KEY = "moyai_plugin_grants"

const GrantSchema = z.object({
  /** The exact install the approval was given for. */
  pin: z.string(),
  approved: z.array(z.string()),
  approvedBy: z.string(),
  approvedAt: z.string(),
})
const GrantsSchema = z.object({ grants: z.record(z.string(), GrantSchema) })

type Pinned = Pick<InstalledMoyaiPlugin, "repoUrl" | "subpath" | "commitSha" | "installedAt">

/**
 * One install: a repository, a folder in it, a commit, and when the plugin was first installed. An approval
 * belongs to exactly one. The install time is kept across updates and is new after a removal, so an approval
 * written late, for a plugin that has since been removed, never matches the same commit installed again.
 */
const pinOf = (plugin: Pinned) => JSON.stringify([plugin.repoUrl, plugin.subpath, plugin.commitSha, plugin.installedAt])

/**
 * The permissions an admin approved for each installed plugin. Nothing is approved by default, and an
 * approval is for one pinned commit: installing another commit leaves the plugin with nothing approved
 * until an admin reads the new manifest and approves again.
 */
export class PluginGrants {
  constructor(private readonly store: Store) {}

  /** What is approved for this install. Empty for any other commit, folder or repository. */
  async approved(plugin: Pinned & { id: string }): Promise<string[]> {
    return (await this.reader())(plugin)
  }

  /** Reads the approvals once and answers for any number of installs, for a caller that lists them all. */
  async reader(): Promise<(plugin: Pinned & { id: string }) => string[]> {
    const { grants } = await this.read(this.store)
    return plugin => {
      const grant = grants[plugin.id]
      return grant && grant.pin === pinOf(plugin) ? grant.approved : []
    }
  }

  /** Records the approval. Only a permission the manifest asked for can be approved. */
  async approve(plugin: Pinned & { id: string }, requested: readonly string[], approved: readonly string[], actorId: string): Promise<string[]> {
    const extra = approved.filter(permission => !requested.includes(permission))
    if (extra.length) {
      throw Object.assign(new Error(`Plugin '${plugin.id}' did not ask for: ${extra.join(", ")}. Only a permission in its manifest can be approved.`), { statusCode: 400 })
    }
    // Kept in the manifest's order, each once, so the stored list reads like the request.
    const kept = requested.filter(permission => approved.includes(permission))
    await this.store.withSettingLock(MOYAI_PLUGIN_GRANTS_SETTING_KEY, async tx => {
      const { grants } = await this.read(tx)
      grants[plugin.id] = { pin: pinOf(plugin), approved: kept, approvedBy: actorId, approvedAt: new Date().toISOString() }
      await tx.putSetting(MOYAI_PLUGIN_GRANTS_SETTING_KEY, { grants })
    })
    return kept
  }

  /** Drops what was approved for a plugin, so installing it again, even at the same commit, starts with nothing approved. */
  async forget(id: string): Promise<void> {
    await this.store.withSettingLock(MOYAI_PLUGIN_GRANTS_SETTING_KEY, async tx => {
      const { grants } = await this.read(tx)
      if (!(id in grants)) return
      delete grants[id]
      await tx.putSetting(MOYAI_PLUGIN_GRANTS_SETTING_KEY, { grants })
    })
  }

  private async read(store: Store): Promise<z.infer<typeof GrantsSchema>> {
    const stored = await store.getSetting(MOYAI_PLUGIN_GRANTS_SETTING_KEY)
    return stored ? GrantsSchema.parse(stored.value) : { grants: {} }
  }
}
