import React from "react"
import { useLocation, useNavigate } from "react-router"
import { appRouteUrl, readAppRoute, type AppRoute } from "../appRoute"

export interface NavigateOptions {
  replace?: boolean
}

export interface AppNavigation {
  route: AppRoute
  pathname: string
  search: string
  hash: string
  githubReturn: { result: string | null; error: string | null }
  setGitHubReturn: React.Dispatch<React.SetStateAction<{ result: string | null; error: string | null }>>
  slackError: string | null
  clearSlackError: () => void
  navigate: (next: AppRoute, options?: NavigateOptions) => void
}

export function useAppRoute(canManageSlack: boolean): AppNavigation {
  const routerLocation = useLocation()
  const routerNavigate = useNavigate()
  const parsed = React.useMemo(
    () => readAppRoute(routerLocation, canManageSlack),
    [canManageSlack, routerLocation],
  )
  const routeRef = React.useRef(parsed.route)
  routeRef.current = parsed.route
  const locationRef = React.useRef(routerLocation)
  locationRef.current = routerLocation

  const [githubReturn, setGitHubReturn] = React.useState(parsed.github)
  const [slackError, setSlackError] = React.useState(parsed.slackError)

  React.useEffect(() => {
    if (parsed.github.result !== null || parsed.github.error !== null) {
      setGitHubReturn(parsed.github)
    }
    if (parsed.slackError !== null) {
      setSlackError(parsed.slackError)
    }
    const canonical = appRouteUrl(parsed.route, routerLocation, parsed.consumed)
    const current = routerLocation.pathname + routerLocation.search + routerLocation.hash
    if (canonical !== current) {
      routerNavigate(canonical, { replace: true })
    }
  }, [parsed, routerLocation, routerNavigate])

  const clearSlackError = React.useCallback(() => {
    const current = routeRef.current
    if (current.tab === "settings" && current.section === "slack") {
      const next = appRouteUrl(current, locationRef.current, ["slack_error"])
      const cur = locationRef.current.pathname + locationRef.current.search + locationRef.current.hash
      if (next !== cur) routerNavigate(next, { replace: true })
    }
    setSlackError(null)
  }, [routerNavigate])

  const navigate = React.useCallback((next: AppRoute, options?: NavigateOptions) => {
    const url = appRouteUrl(next)
    const cur = locationRef.current.pathname + locationRef.current.search + locationRef.current.hash
    if (url !== cur) {
      routerNavigate(url, { replace: options?.replace })
    }
  }, [routerNavigate])

  return {
    route: parsed.route,
    pathname: routerLocation.pathname,
    search: routerLocation.search,
    hash: routerLocation.hash,
    githubReturn,
    setGitHubReturn,
    slackError,
    clearSlackError,
    navigate,
  }
}
