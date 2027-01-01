import type { LucideIcon } from "lucide-react"
import type { UsageAnalyticsToolRow } from "@moyai/shared"
import liteLLMBlue from "../assets/litellm-logo-blue.png"
import liteLLMWhite from "../assets/litellm-logo-white.png"
import moyaiMark from "../assets/moyai-mark.png"
import { monogram, usageToolLogo, type UsageToolKind } from "../usageTools"
import { EmptyState } from "./ManagementUI"
import { ConnectorIcon } from "./Mention"

const LOGO_SIZE = 18

function ToolLogo({ row, kind }: { row: UsageAnalyticsToolRow; kind: UsageToolKind }) {
  const logo = usageToolLogo(row, kind)
  if (logo.type === "moyai") return <img src={moyaiMark} width={LOGO_SIZE} height={LOGO_SIZE} alt="" />
  if (logo.type === "litellm") return <>
    {/* The wordmark's square mark is its left end. */}
    <img className="moyai-brand-mark-dark an-tool-logo-mark" src={liteLLMWhite} width={LOGO_SIZE} height={LOGO_SIZE} alt="" />
    <img className="moyai-brand-mark-light an-tool-logo-mark" src={liteLLMBlue} width={LOGO_SIZE} height={LOGO_SIZE} alt="" />
  </>
  return <ConnectorIcon name={logo.name} logoUrl={logo.logoUrl} size={LOGO_SIZE}
    fallback={<span className="an-tool-monogram">{monogram(row.name)}</span>} />
}

/** MCP servers or skills, most used first. */
export function UsageToolsTable({ rows, kind, icon, note }: {
  rows: UsageAnalyticsToolRow[]
  kind: UsageToolKind
  icon: LucideIcon
  note: string
}) {
  const mcp = kind === "mcp"
  if (rows.length === 0) return <EmptyState
    icon={icon}
    title={mcp ? "No MCP tool calls in this period" : "No skill loads in this period"}
    description={note}
  />
  const top = Math.max(...rows.map(row => row.callsCount))
  return (
    <>
      <div className="an-table-scroll">
        <table className="an-table an-tools-table">
          <thead>
            <tr>
              <th>{mcp ? "MCP server" : "Skill"}</th>
              <th className="num">{mcp ? "Calls" : "Loads"}</th>
              <th className="num">Sessions</th>
              <th className="num">Users</th>
              <th className="num">Share</th>
              <th className="an-tool-bar-col" aria-hidden />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={`${row.source ?? kind}:${row.id}`}>
                <td>
                  <div className="an-tool-cell">
                    <span className="an-tool-rank">{index + 1}</span>
                    <span className="an-tool-logo"><ToolLogo row={row} kind={kind} /></span>
                    <span className="an-tool-name">{row.name}</span>
                    {row.source === "builtin" && <span className="an-area-pill">Built in</span>}
                  </div>
                </td>
                <td className="num strong">{row.callsCount.toLocaleString("en-US")}</td>
                <td className="num">{row.sessionsCount.toLocaleString("en-US")}</td>
                <td className="num">{row.usersCount.toLocaleString("en-US")}</td>
                <td className="num">{(row.shareOfCalls * 100).toFixed(1)}%</td>
                <td className="an-tool-bar-col">
                  <span className="an-size-bar" aria-hidden>
                    <span className="an-size-seg an-tool-bar-fill" style={{ width: `${(row.callsCount / top) * 100}%` }} />
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="an-empty-note an-tool-note">{note}</p>
    </>
  )
}
