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
import { OnePasswordConnection } from "./OnePasswordConnection"
import { SlackAccess } from "./SlackAccount"
import { TeamsLogo } from "./TeamsSetup"
import "./settings.css"

const MicrosoftTeams = React.lazy(() => import("./MicrosoftTeams"))
const WorkspaceIntegrations = React.lazy(() => import("./WorkspaceIntegrations"))

type OAuthReturn = { result: string | null; error: string | null }

export function Connections({ provider, workspace, admin, allowOnePassword, allowToolChoice, onSelect, githubReturn, onGitHubReturnHandled, gitLabReturn, slackError, onSlackReturnHandled }: {
  provider?: ConnectionProvider
  workspace?: true
  admin: boolean
  allowOnePassword: boolean
  allowToolChoice?: boolean
  onSelect: (provider?: ConnectionProvider, workspace?: true) => void
  githubReturn: OAuthReturn
  onGitHubReturnHandled: () => void
  gitLabReturn: OAuthReturn
  slackError: string | null
  onSlackReturnHandled: () => void
}) {
  const managingWorkspace = admin && workspace === true
  const activeProvider = provider === "onepassword" && !(allowOnePassword && managingWorkspace) ? undefined : provider
  return activeProvider ? <ProviderConnection key={`${managingWorkspace}:${activeProvider}`} provider={activeProvider} workspace={managingWorkspace}
    allowToolChoice={allowToolChoice} onBack={() => onSelect()} githubReturn={githubReturn}
    onGitHubReturnHandled={onGitHubReturnHandled} gitLabReturn={gitLabReturn}
    slackError={slackError} onSlackReturnHandled={onSlackReturnHandled} />
    : <div className="settings-section connections-overview">
      <PanelHeader title="Connections" description={admin ? "Link your accounts or manage workspace apps." : "Link your accounts to use them with Moyai."} />
      <ConnectionList onSelect={provider => onSelect(provider)} />
      {admin && <ConnectionList workspace allowOnePassword={allowOnePassword} onSelect={provider => onSelect(provider, true)} />}
    </div>
}

function ProviderConnection({ provider, workspace, allowToolChoice, onBack, githubReturn, onGitHubReturnHandled, gitLabReturn, slackError, onSlackReturnHandled }: {
  provider: ConnectionProvider
  workspace: boolean
  allowToolChoice?: boolean
  onBack: () => void
  githubReturn: OAuthReturn
  onGitHubReturnHandled: () => void
  gitLabReturn: OAuthReturn
  slackError: string | null
  onSlackReturnHandled: () => void
}) {
  const name = connectionNames[provider]
  return <div className="settings-section">
    <div><Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft />Back to Connections</Button></div>
    <p className="management-muted">{workspace ? "Workspace apps" : "Your accounts"}</p>
    <React.Suspense fallback={<p role="status">Loading {name} settings…</p>}>
      {provider === "github" && <>
        <PanelHeader title={name} />
        <div className="git-providers"><GitHubAccess workspace={workspace} result={githubReturn.result}
          returnError={githubReturn.error} onReturnHandled={onGitHubReturnHandled} /></div>
      </>}
      {provider === "gitlab" && <>
        <PanelHeader title={name} />
        <div className="git-providers">{gitProviders.filter(value => value.id === provider).map(value => (
          <GitProviderAccess key={value.id} provider={value} workspace={workspace}
            result={workspace ? null : gitLabReturn.result} returnError={workspace ? null : gitLabReturn.error} />
        ))}</div>
      </>}
      {provider === "slack" && (workspace
        ? <WorkspaceIntegrations returnError={slackError} onReturnHandled={onSlackReturnHandled} />
        : <><PanelHeader title={name} /><SlackAccess allowToolChoice={allowToolChoice} /></>)}
      {provider === "microsoft-teams" && (workspace
        ? <MicrosoftTeams />
        : <><PanelHeader title={name} /><ChatSurfaceAccess surface="teams" name={name}
            allowToolChoice={allowToolChoice} setup={() => <p className="management-muted">Ask an admin to connect Microsoft Teams.</p>} /></>)}
      {provider === "onepassword" && <OnePasswordConnection />}
    </React.Suspense>
  </div>
}

const loadGitHub = async () => {
  const status = await api.githubStatus()
  return status.installed && Boolean(status.permissions && status.permissions.contents !== "none") && !status.suspended
}
const loadGitLab = async () => {
  const status = await api.gitProviderStatus("gitlab")
  return status.configured
}
const loadGitHubAccount = async () => Boolean((await api.githubStatus()).linkedAccount)
const loadGitLabAccount = async () => {
  const status = await api.gitProviderStatus("gitlab")
  return status.configured && status.connected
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
  return connectionStatus(data, error)
}

function connectionStatus(data: boolean | undefined, error: string): ConnectionStatus {
  if (error) return "unavailable"
  if (data === undefined) return "loading"
  return data ? "connected" : "disconnected"
}

const skipOnePassword = async () => undefined

function ConnectionList({ workspace = false, allowOnePassword = false, onSelect }: {
  workspace?: boolean; allowOnePassword?: boolean; onSelect: (provider: ConnectionProvider) => void
}) {
  const github = useConnectionStatus(workspace ? loadGitHub : loadGitHubAccount)
  const gitlab = useConnectionStatus(workspace ? loadGitLab : loadGitLabAccount)
  const slack = useConnectionStatus(workspace ? loadSlackWorkspace : loadSlackAccount)
  const teams = useConnectionStatus(workspace ? loadTeamsWorkspace : loadTeamsAccount)
  const { data: onePassword, error: onePasswordError } = useLoad(allowOnePassword ? api.onePassword : skipOnePassword)
  const vaultCount = onePassword?.vaults.length
  const title = workspace ? "Workspace apps" : "Your accounts"
  return <section className="settings-section-group" aria-label={title}>
    <h2>{title}</h2>
    <ConnectionOverview statuses={{ github, gitlab, slack, "microsoft-teams": teams }} onSelect={onSelect}
      onePassword={allowOnePassword ? { status: connectionStatus(vaultCount === undefined ? undefined : vaultCount > 0, onePasswordError), vaultCount } : undefined}
      TeamsIcon={TeamsLogo} action={workspace ? "Configure" : "Manage"} nested />
  </section>
}
