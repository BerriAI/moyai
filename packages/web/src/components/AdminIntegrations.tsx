import React from "react"
import { ArrowRight, ExternalLink, Github, Plug, Plus } from "lucide-react"
import type { GitHubSettingsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, PanelHeader, errorMessage } from "./ManagementUI"
import { GitHubSettingsDialog } from "./GitHubSettingsDialog"
import { ToolServerGuide } from "./IntegrationsPanel"

export function AdminIntegrations({ onWorkspace }: { onWorkspace: () => void }) {
  const [view, setView] = React.useState<GitHubSettingsView>()
  const [dialog, setDialog] = React.useState<"github" | "mcp" | null>(null)
  const [result, setResult] = React.useState(() => new URLSearchParams(location.search).get("github"))
  const [error, setError] = React.useState("")
  const load = React.useCallback(async () => {
    setView(undefined)
    setError("")
    try { setView(await api.githubSettings()) }
    catch (e) { setError(errorMessage(e)) }
  }, [])
  React.useEffect(() => { void load() }, [load])

  const settings = view?.settings
  const configured = settings && settings.mode !== "disabled"
  const installApp = settings?.mode === "oauth" && settings.clientType === "github_app" && settings.appSlug
  const close = () => setDialog(null)
  const closeSettings = () => {
    close()
    void load()
  }
  let githubAccess = "Choose how agents access repositories and open pull requests."
  if (settings?.mode === "app") githubAccess = `Everyone uses the GitHub App installed on ${settings.organization}.`
  if (settings?.mode === "oauth") {
    githubAccess = settings.clientType === "github_app"
      ? "Each user connects their account. The app installation limits which repositories they can access."
      : "Each user connects their account and grants access to repositories allowed by GitHub."
  }

  return <div className="management-panel integrations-panel">
    <div className="panel-content">
      <PanelHeader eyebrow="Admin" title="Integrations" description="Manage how agents connect to tools across this Moyai deployment.">
        <Button variant="outline" onClick={onWorkspace}>Workspace integrations <ArrowRight size={14} /></Button>
      </PanelHeader>
      {error && <ErrorNotice>{error}<Button variant="outline" onClick={load}>Retry</Button></ErrorNotice>}
      {result === "registration_failed" && <ErrorNotice>
        Moyai couldn’t save the GitHub App. If GitHub created it, choose “Use an existing GitHub App” and generate a client secret in GitHub.
      </ErrorNotice>}
      {result === "saved" && view && <p role="status" className="management-status active">
        {configured ? "GitHub settings saved." : "GitHub disabled."}
      </p>}
      <section className="integration-grid" aria-label="Manage integrations">
        <button type="button" className="integration-card" disabled={!view} onClick={() => setDialog("github")}>
          <div className="integration-card-top">
            <span className="integration-icon"><Github size={20} /></span>
            <span className="integration-status">{!view ? (error ? "Unavailable" : "Loading…") : configured ? "Configured" : "Setup required"}</span>
          </div>
          <h3>GitHub</h3>
          <p>{githubAccess}</p>
          <div className="integration-card-footer">
            <span>{settings?.mode === "app" ? "Shared GitHub App" : "Per-user OAuth"}</span>
            <span>{view?.locked ? "View settings" : configured ? "Manage GitHub" : "Set up GitHub"} <ArrowRight size={14} /></span>
          </div>
        </button>
        <button type="button" className="integration-card" onClick={() => setDialog("mcp")}>
          <div className="integration-card-top"><span className="integration-icon"><Plug size={20} /></span></div>
          <h3>MCP servers</h3>
          <p>Connect tool servers and grant teams access through LiteLLM Gateway.</p>
          <div className="integration-card-footer"><span>LiteLLM Gateway</span><span>Add tool server <Plus size={14} /></span></div>
        </button>
      </section>
      {installApp && <div className="github-install" role="status">
        <div>
          <strong>{result === "registered" ? "GitHub App created" : installApp}</strong>
          <p className="integration-help">Install the app on GitHub to choose repositories. Each user can then connect from Workspace integrations.</p>
        </div>
        <Button asChild><a href={`https://github.com/apps/${encodeURIComponent(installApp)}/installations/new`} rel="noreferrer">Install GitHub App <ExternalLink size={14} /></a></Button>
      </div>}
      {dialog === "github" && view && <GitHubSettingsDialog view={view} close={closeSettings} saved={() => {
        setResult("saved")
        closeSettings()
      }} />}
      {dialog === "mcp" && <ToolServerGuide close={close} refresh={onWorkspace} />}
    </div>
  </div>
}
