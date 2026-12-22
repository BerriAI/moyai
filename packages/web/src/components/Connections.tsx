import React from "react"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { ConnectionProvider } from "../appRoute"
import { ApiError, api } from "../v2-api"
import { ChatSurfaceAccess } from "./ChatSurfaceAccount"
import { ConnectionOverview, connectionNames, type ConnectionStatus } from "./ConnectionOverview"
import { GitHubAccess } from "./GitHubAccess"
import { GitProviderAccess, gitProviders } from "./GitProviderAccess"
import { PanelHeader, useLoad } from "./ManagementUI"
import { SlackAccess } from "./SlackAccount"
import { TeamsLogo } from "./TeamsSetup"

const MicrosoftTeams = React.lazy(() => import("./MicrosoftTeams"))
const WorkspaceIntegrations = React.lazy(() => import("./WorkspaceIntegrations"))

type OAuthReturn = { result: string | null; error: string | null }

export function Connections({ provider, admin, allowToolChoice, onSelect, githubReturn, onGitHubReturnHandled, gitLabReturn, slackError, onSlackReturnHandled }: {
  provider?: ConnectionProvider
  admin: boolean
  allowToolChoice?: boolean
  onSelect: (provider?: ConnectionProvider) => void
  githubReturn: OAuthReturn
  onGitHubReturnHandled: () => void
  gitLabReturn: OAuthReturn
  slackError: string | null
  onSlackReturnHandled: () => void
}) {
  if (!provider) return <ConnectionList admin={admin} onSelect={onSelect} />
  const name = connectionNames[provider]
  return <div className="settings-section" key={provider}>
    <div><Button variant="ghost" size="sm" onClick={() => onSelect()}><ArrowLeft />Back to Connections</Button></div>
    <React.Suspense fallback={<p role="status">Loading {name} settings…</p>}>
      {provider === "github" && <>
        <PanelHeader title={name} />
        <div className="git-providers"><GitHubAccess admin={admin} result={githubReturn.result}
          returnError={githubReturn.error} onReturnHandled={onGitHubReturnHandled} /></div>
      </>}
      {provider === "gitlab" && <>
        <PanelHeader title={name} />
        <div className="git-providers">{gitProviders.filter(value => value.id === provider).map(value => (
          <GitProviderAccess key={value.id} provider={value} admin={admin}
            result={gitLabReturn.result} returnError={gitLabReturn.error} />
        ))}</div>
      </>}
      {provider === "slack" && (admin
        ? <WorkspaceIntegrations allowToolChoice={allowToolChoice} returnError={slackError} onReturnHandled={onSlackReturnHandled} />
        : <><PanelHeader title={name} /><SlackAccess allowToolChoice={allowToolChoice} /></>)}
      {provider === "microsoft-teams" && (admin
        ? <MicrosoftTeams allowToolChoice={allowToolChoice} />
        : <><PanelHeader title={name} /><ChatSurfaceAccess surface="teams" name={name}
            allowToolChoice={allowToolChoice} setup={() => <p className="management-muted">Ask an admin to connect Microsoft Teams.</p>} /></>)}
    </React.Suspense>
  </div>
}

const loadGitHub = async () => {
  const status = await api.githubStatus()
  return status.installed && !status.suspended && status.permissions?.contents !== "none"
}
const loadGitLab = async () => {
  const status = await api.gitProviderStatus("gitlab")
  return status.configured && (status.connected || status.bot)
}
const loadSlackWorkspace = async () => (await api.slackStatus()).state === "running"
const loadSlackAccount = async () => (await api.slackBot()).linked
const loadTeamsWorkspace = async () => {
  const status = await api.teamsStatus()
  return Boolean(status.revision || status.deployment)
}
const loadTeamsAccount = async () => {
  try {
    return (await api.chatSurfaceStatus("teams")).linked
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return false
    throw error
  }
}

function useConnectionStatus(load: () => Promise<boolean>): ConnectionStatus {
  const { data, error } = useLoad(load)
  if (error) return "unavailable"
  if (data === undefined) return "loading"
  return data ? "connected" : "disconnected"
}

function ConnectionList({ admin, onSelect }: { admin: boolean; onSelect: (provider: ConnectionProvider) => void }) {
  const github = useConnectionStatus(loadGitHub)
  const gitlab = useConnectionStatus(loadGitLab)
  const slack = useConnectionStatus(admin ? loadSlackWorkspace : loadSlackAccount)
  const teams = useConnectionStatus(admin ? loadTeamsWorkspace : loadTeamsAccount)
  return <div className="settings-section connections-overview">
    <PanelHeader title="Connections" description="Connect Moyai to your repositories and team workspaces." />
    <ConnectionOverview statuses={{ github, gitlab, slack, "microsoft-teams": teams }} onSelect={onSelect} TeamsIcon={TeamsLogo} />
  </div>
}
