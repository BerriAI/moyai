/** One Git location the operator allows server plugins to come from: a host and an owner or repository path. */
export interface PluginSource {
  host: string
  path: string
}

// https only, no user, password, port tricks, query, fragment or encoded characters. Anything else does not parse.
const SOURCE_URL = /^https:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::\d{1,5})?)((?:\/[A-Za-z0-9._-]+)+)\/?$/

function parseSourceUrl(raw: string): PluginSource | null {
  const match = SOURCE_URL.exec(raw.trim())
  if (!match) return null
  const segments = match[2]!.slice(1).split("/")
  if (segments.some(segment => segment === "." || segment === "..")) return null
  const last = segments.length - 1
  if (segments[last]!.endsWith(".git")) segments[last] = segments[last]!.slice(0, -".git".length)
  if (segments[last] === "" || segments[last] === "." || segments[last] === "..") return null
  return { host: match[1]!.toLowerCase(), path: `/${segments.join("/")}` }
}

/**
 * Reads `MOYAI_PLUGIN_SOURCES`: comma or line separated `https://host/owner` or
 * `https://host/owner/repo` entries. Empty means server plugins are off. A bad entry throws, so a
 * typo stops the server instead of silently allowing nothing or too much.
 */
export function parsePluginSources(raw: string | undefined): PluginSource[] {
  return (raw ?? "").split(/[,\n]/).map(entry => entry.trim()).filter(Boolean).map(entry => {
    const source = parseSourceUrl(entry)
    if (!source) {
      throw new Error(`MOYAI_PLUGIN_SOURCES has an entry that is not https://host/owner or https://host/owner/repo: ${entry}`)
    }
    return source
  })
}

/**
 * True when the repository is one of the sources or inside one. The URL is parsed, never compared
 * as a string prefix: the host must be equal and the path must be equal or continue at a `/`.
 */
export function pluginSourceAllowed(sources: readonly PluginSource[], repoUrl: string): boolean {
  const repo = parseSourceUrl(repoUrl)
  if (!repo) return false
  return sources.some(source => source.host === repo.host && (repo.path === source.path || repo.path.startsWith(`${source.path}/`)))
}

/** Git settings for fetching plugin code: a source that redirects is refused, not followed. */
export const PLUGIN_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.followRedirects",
  GIT_CONFIG_VALUE_0: "false",
}
