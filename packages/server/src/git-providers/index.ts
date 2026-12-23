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
  (config: AppConfig, store: Store) => GitProvider> = {
  gitlab: (config, store) => new GitLabProvider(config, store),
}

/** The non-GitHub providers registered on this deployment. */
export function configuredProviders(config: AppConfig, store: Store): GitProvider[] {
  return Object.values(providerFactories).map(create => create(config, store))
}
