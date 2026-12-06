import { useEffect, useRef } from "react"

export function isLensRoute(route: string) {
  return route === "lens" || route.startsWith("lens?")
}

export function inspectInLens(sessionId: string) {
  return `#lens?${new URLSearchParams({ tab: "traces", moyai_session: sessionId })}`
}

export function LensView({ uiUrl, route }: { uiUrl: string; route: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const search = route.slice("lens".length)
  const source = uiUrl + search

  useEffect(() => {
    document.title = "Lens · Moyai"
    frame.current?.focus()
  }, [])

  return <iframe ref={frame} title="Lens" className="lens-frame" src={source} />
}
