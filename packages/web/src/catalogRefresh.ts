import React from "react"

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

export function useScopedCatalog<Catalog>(
  load: () => Promise<Catalog>, onLoad: (catalog: Catalog) => void,
  accountId: string | undefined,
) {
  const scope = React.useMemo(() => ({ accountId }), [accountId])
  const active = React.useRef<typeof scope | null>(null)
  const [result, setResult] = React.useState<{ scope: typeof scope; catalog?: Catalog; failed?: boolean }>()
  React.useLayoutEffect(() => {
    active.current = scope
    return () => { active.current = null }
  }, [scope])
  const refresh = React.useMemo(() => {
    const request = createCatalogRefresher(load, catalog => {
      setResult({ scope, catalog })
      onLoad(catalog)
    })
    return (accept: () => boolean = () => true) => request(() => active.current === scope && accept())
  }, [scope, load, onLoad])
  const markFailed = React.useCallback(() => {
    if (active.current === scope) setResult(current => current?.scope === scope && current.catalog
      ? current : { scope, failed: true })
  }, [scope])
  return {
    catalog: result?.scope === scope ? result.catalog : undefined,
    failed: result?.scope === scope && result.failed === true,
    refresh,
    markFailed,
  }
}

export function harnessCatalogAllowsYolo(catalog?: { yoloAllowed?: boolean }): boolean {
  return catalog?.yoloAllowed === true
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
