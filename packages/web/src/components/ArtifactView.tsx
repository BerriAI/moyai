import React from "react"
import { ArrowUpRight, Globe, LoaderCircle } from "lucide-react"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import "./session.css"

/**
 * Shows a page from the gateway's artifact store inside the Moyai UI. The
 * content stays hosted on the gateway, embedded as-is, so the gateway applies
 * the signed-in viewer's own permissions when it serves the page.
 */
export function ArtifactView({ artifactId }: { artifactId: string }) {
  const [url, setUrl] = React.useState<string>()
  const [error, setError] = React.useState<string>()
  React.useEffect(() => {
    const abort = new AbortController()
    setUrl(undefined)
    setError(undefined)
    api.artifact(artifactId, abort.signal)
      .then(({ url }) => setUrl(url))
      .catch(err => { if (!abort.signal.aborted) setError(errorMessage(err)) })
    return () => abort.abort()
  }, [artifactId])
  return <div className="artifact-view">
    <header className="artifact-view-header">
      <h1><Globe size={15} aria-hidden /> Gateway artifact</h1>
      {url && <a href={url} target="_blank" rel="noreferrer">Open on gateway <ArrowUpRight size={14} aria-hidden /></a>}
    </header>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!error && !url && <p className="working" role="status"><LoaderCircle size={15} className="spinning" aria-hidden /> Loading artifact…</p>}
    {url && <iframe className="artifact-frame" src={url} title="Gateway artifact" />}
  </div>
}
