import { connectorLabel, connectorTarget, type ConnectorCatalog, type GatewayMcpServer } from "@moyai/shared"

export function connectorAction(catalog: Partial<ConnectorCatalog> & { mcps: GatewayMcpServer[] }, name: string, intent: "use" | "share" = "use") {
  const key = name.trim().toLowerCase()
  const supported = key === "linear" || key === "pylon"
  const matches = catalog.mcps.filter(item => item.id === key || item.name.toLowerCase() === key ||
    connectorLabel(item.name).toLowerCase() === key)
  if (!catalog.action) {
    // Older gateways list servers without reporting individual sign-in or setup permissions.
    if (intent === "use" && matches.length) return { message: "This connector is listed. Try its available MCP tools. If sign-in is required, open Integrations." }
    return { message: "Review connector setup in LiteLLM.", target: "dashboard", label: "View setup" }
  }
  if (intent === "share") {
    if (catalog.action !== "configure") return { message: "Only a gateway administrator can share a connector." }
    if (!supported || !catalog.teams?.length) return { message: "Review sharing in LiteLLM.", target: "dashboard", label: "View setup" }
    return { message: "Review teams and permissions before sharing.", target: "share-" + key, label: "Share " + connectorLabel(key) }
  }
  const server = matches.find(item => item.state === "connected") ?? matches.find(item => item.state === "connect") ?? matches[0]
  if (server?.state === "connected") return { message: "Connected. Use the connector’s available MCP tools." }
  if (server?.state === "connect") return { message: "Sign in with your own account.", target: connectorTarget(server.id) ?? "new", label: "Connect" }
  if (catalog.pending?.some(item => connectorLabel(item).toLowerCase() === key)) return { message: "Pending admin approval." }
  if (server && (server.state !== "external" || catalog.action !== "configure")) {
    return { message: "Check this connector in Integrations. Its credentials or availability could not be confirmed.",
      target: connectorTarget(server.id) ?? "new", label: "View connector" }
  }
  if (catalog.action === "none") return { message: "This connector is unavailable for this account. Ask your administrator." }
  if (!supported) return { message: "Review connector setup in LiteLLM.", target: "dashboard", label: "View setup" }
  const label = catalog.action === "request" ? "Request connector" : "Set up connector"
  return { message: "Review setup in Integrations. No changes have been made.", target: "setup-" + key, label }
}
