export function createCatalogRefresher<Catalog>(
  load: () => Promise<Catalog>,
  apply: (catalog: Catalog) => void,
) {
  let requested = 0
  let applied = 0
  return async (accept: () => boolean = () => true) => {
    const request = ++requested
    const catalog = await load()
    if (!accept() || request < applied) return
    applied = request
    apply(catalog)
  }
}

export async function saveAndRefreshCatalog<Settings>(
  save: () => Promise<Settings>,
  applySaved: (settings: Settings) => void,
  refresh: () => Promise<void>,
) {
  applySaved(await save())
  try {
    await refresh()
  } catch (cause) {
    throw new Error("Settings were saved, but the harness catalog could not be refreshed. Reload the page to use the updated settings.", { cause })
  }
}
