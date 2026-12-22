import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { GitLabProvider } from "./gitlab.js"
import type { GitProvider, GitProviderId } from "./types.js"

/**
 * Every provider besides GitHub. To add one, implement GitProvider and list its
 * factory here: tracking, watches, the git relay, workspace catalogs, account
 * routes and webhooks all pick it up from the registry.
 */
export const providerFactories: Record<Exclude<GitProviderId, "github">,
  (config: AppConfig, store: Store) => GitProvider | undefined> = {
  gitlab: (config, store) => GitLabProvider.fromConfig(config, store),
}

/** The non-GitHub providers this deployment has configured. */
export function configuredProviders(config: AppConfig, store: Store): GitProvider[] {
  return Object.values(providerFactories).flatMap(create => create(config, store) ?? [])
}
