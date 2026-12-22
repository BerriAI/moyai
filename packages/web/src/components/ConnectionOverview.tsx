import React from "react"
import { ChevronRight, Github, Gitlab, Slack } from "lucide-react"
import type { ConnectionProvider } from "../appRoute"

export const connectionNames: Record<ConnectionProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  slack: "Slack",
  "microsoft-teams": "Microsoft Teams",
}

export type ConnectionStatus = "connected" | "disconnected" | "loading" | "unavailable"

const statusLabels: Record<ConnectionStatus, string> = {
  connected: "Connected",
  disconnected: "Not connected",
  loading: "Checking connection…",
  unavailable: "Status unavailable",
}

const groups = [
  { title: "Git providers", providers: ["github", "gitlab"] },
  { title: "Communication", providers: ["slack", "microsoft-teams"] },
] as const

export function ConnectionOverview({ statuses, onSelect, TeamsIcon, action = "Configure", nested = false }: {
  statuses: Record<ConnectionProvider, ConnectionStatus>
  onSelect: (provider: ConnectionProvider) => void
  TeamsIcon: React.ComponentType<{ size: number }>
  action?: string
  nested?: boolean
}) {
  const id = React.useId()
  const icons = { github: Github, gitlab: Gitlab, slack: Slack, "microsoft-teams": TeamsIcon }
  const Heading = nested ? "h3" : "h2"
  return groups.map(({ title, providers }) => <section key={title} className="connection-group" aria-label={title}>
    <Heading className="settings-subheading">{title}</Heading>
    <div className="connection-list">
      {providers.map(provider => {
        const Icon = icons[provider]
        const name = connectionNames[provider]
        const status = statuses[provider]
        return <button key={provider} type="button" className="connection-row" aria-label={`${action} ${name}`} aria-describedby={`${id}-${provider}`}
          onClick={() => onSelect(provider)}>
          <Icon size={21} aria-hidden="true" />
          <span className="connection-copy">
            <strong>{name}</strong>
            <span id={`${id}-${provider}`} className={`management-status${status === "connected" ? " active" : ""}`}>{statusLabels[status]}</span>
          </span>
          <span className="connection-action">{action} <ChevronRight size={16} aria-hidden="true" /></span>
        </button>
      })}
    </div>
  </section>)
}
