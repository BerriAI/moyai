/** @typedef {{type: "http", name: string, url: string, headers: []}} RelayServer */

/**
 * @param {unknown} value
 * @returns {value is RelayServer}
 */
function isRelayServer(value) {
  return value !== null && typeof value === "object" &&
    "type" in value && value.type === "http" &&
    "name" in value && typeof value.name === "string" && /^[a-z][a-z0-9_-]*$/.test(value.name) &&
    "url" in value && typeof value.url === "string" &&
    "headers" in value && Array.isArray(value.headers) && value.headers.length === 0
}

/**
 * @typedef {{name: string, status: string, config?: {type: string, url?: string}}} ServerStatus
 * @typedef {{mcpServers: readonly unknown[]}} CreationParams
 * @typedef {{queryClosed?: boolean, tornDown?: boolean, resumedFromHistory?: boolean,
 *   creationParams: CreationParams, turnQueue?: readonly unknown[], sessionFingerprint?: string,
 *   query?: {mcpServerStatus(): Promise<ServerStatus[]>,
 *     setMcpServers?(configs: Configs): Promise<{added: string[], removed: string[], errors: Record<string, unknown>}>}}} PreparedSession
 * @typedef {Record<string, unknown>} Configs
 */

/** @type {WeakSet<PreparedSession>} */
const extendable = new WeakSet()
/** @type {WeakSet<PreparedSession>} */
const configuring = new WeakSet()

/**
 * @param {ServerStatus[]} status
 * @param {RelayServer[]} servers
 */
function connected(status, servers) {
  return servers.every(({ name, url }) => status.some(server =>
    server.name === name && server.status === "connected" && server.config?.type === "http" && server.config.url === url))
}

/**
 * @param {{sessions: Record<string, PreparedSession>, assertNoChildSession(id: string, action: string): void,
 *   teardownSession(id: string): Promise<unknown>}} agent
 * @param {{sessionId?: unknown, mcpServers?: unknown, exact?: unknown}|null|undefined} params
 * @param {{sdkMcpServers(servers: RelayServer[]): Promise<{configs: Configs, unserved: unknown[]}>,
 *   computeSessionFingerprint(params: CreationParams): string, internalError(data: undefined, message: string): Error}} deps
 */
export async function attachPreparedMcp(agent, params, { sdkMcpServers, computeSessionFingerprint, internalError }) {
  const refuse = { attached: false }
  if (typeof params?.sessionId !== "string" || !Object.hasOwn(agent.sessions, params.sessionId)) return refuse
  const { sessionId, mcpServers: servers, exact } = params
  const session = agent.sessions[sessionId]
  const current = session.creationParams?.mcpServers
  const extending = current?.length !== 0
  if (session.queryClosed || session.tornDown || session.resumedFromHistory ||
    !Array.isArray(current) || (extending && (exact !== true || !extendable.has(session))) ||
    configuring.has(session) || session.turnQueue?.length ||
    typeof session.query?.setMcpServers !== "function" || !Array.isArray(servers) || !servers.length ||
    !servers.every(isRelayServer)) return refuse

  agent.assertNoChildSession(sessionId, "configure MCP for")
  const names = new Set(servers.map(server => server.name))
  const prefix = /^http:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9_-]{43}\/mcp\//.exec(servers[0].url)?.[0]
  if (!prefix || names.size !== servers.length || servers.some(server => server.url !== prefix + server.name)) return refuse

  if (!current.every(isRelayServer) || current.length >= servers.length ||
      !current.every(server => servers.some(next => next.name === server.name && next.url === server.url))) return refuse
  const retained = new Set(current.map(server => server.name))
  const addedNames = new Set(servers.filter(server => !retained.has(server.name)).map(server => server.name))

  configuring.add(session)
  try {
    const { configs, unserved } = await sdkMcpServers(servers)
    if (unserved.length) return refuse
    const before = await session.query.mcpServerStatus()
    if (!extending && before.some(server => names.has(server.name))) return refuse
    const existing = exact === true ? new Set() : new Set(before.map(server => server.name))
    if (exact === true && (!connected(before, current) || before.length !== retained.size ||
        before.some(server => !retained.has(server.name)))) {
      throw new Error("Prepared MCP attachment changed")
    }

    const result = await session.query.setMcpServers(configs)
    const after = await session.query.mcpServerStatus()
    const added = new Set(result.added)
    if (agent.sessions[sessionId] !== session || Object.keys(result.errors).length || result.removed.length ||
      result.added.length !== addedNames.size || [...addedNames].some(name => !added.has(name)) ||
      new Set(after.map(server => server.name)).size !== after.length || !connected(after, servers) ||
      after.some(server => !names.has(server.name) && !existing.has(server.name))) {
      throw new Error("Incomplete MCP attachment")
    }
    session.creationParams = { ...session.creationParams, mcpServers: servers }
    session.sessionFingerprint = computeSessionFingerprint(session.creationParams)
    if (extending) extendable.delete(session)
    else if (exact === true) extendable.add(session)
    return { attached: true, servers: [...names] }
  } catch {
    await agent.teardownSession(sessionId)
    throw internalError(undefined, "Could not attach the authorized MCP servers")
  } finally {
    configuring.delete(session)
  }
}
