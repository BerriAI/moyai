import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = process.argv[2]
if (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version !== "0.118.0") {
  throw new Error("Unexpected Claude ACP version")
}
const path = join(root, "dist/v1/acp-agent.js")
const source = readFileSync(path, "utf8")
const initialize = '.onRequest(methods.agent.initialize, (ctx) => agent.initialize(ctx.params))'
if (source.split(initialize).length !== 2) throw new Error("Unexpected Claude ACP v1 initialize handler")

writeFileSync(path, source.replace(initialize, String.raw`
        .onRequest(methods.agent.initialize, async (ctx) => {
            const result = await agent.initialize(ctx.params);
            return { ...result, _meta: { ...result._meta, moyaiPreparedMcp: true } };
        })
        .onRequest("_moyai/attach_prepared_mcp", { parse: params => params }, async ({ params }) => {
            if (typeof params?.sessionId !== "string") return { attached: false };
            const session = agent.sessions[params.sessionId];
            const servers = params.mcpServers;
            if (!session || session.queryClosed || session.tornDown || session.resumedFromHistory ||
                session.creationParams?.mcpServers?.length !== 0 || session.turnQueue?.length ||
                typeof session.query?.setMcpServers !== "function" || !Array.isArray(servers) || !servers.length ||
                !servers.every(s => s?.type === "http" && typeof s.name === "string" && /^[a-z][a-z0-9_-]*$/.test(s.name) &&
                    typeof s.url === "string" && Array.isArray(s.headers) && !s.headers.length)) {
                return { attached: false };
            }
            agent.assertNoChildSession(params.sessionId, "configure MCP for");
            const names = servers.map(s => s.name);
            const first = /^http:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9_-]{43}\/mcp\//.exec(servers[0].url);
            if (!first || new Set(names).size !== names.length ||
                servers.some(s => s.url !== first[0] + s.name)) return { attached: false };
            const { configs, unserved } = await sdkMcpServers(servers);
            if (unserved.length) return { attached: false };
            try {
                const before = await session.query.mcpServerStatus();
                if (before.some(s => names.includes(s.name))) return { attached: false };
                const result = await session.query.setMcpServers(configs);
                const status = await session.query.mcpServerStatus();
                if (agent.sessions[params.sessionId] !== session || Object.keys(result.errors).length ||
                    result.removed.length || result.added.length !== names.length || !names.every(name =>
                        result.added.includes(name) && status.some(s => s.name === name && s.status === "connected" &&
                            s.config?.type === "http" && s.config.url === configs[name].url)) ||
                    status.some(s => !names.includes(s.name) && !before.some(existing => existing.name === s.name))) {
                    throw new Error("Incomplete MCP attachment");
                }
                session.creationParams = { ...session.creationParams, mcpServers: servers };
                session.sessionFingerprint = computeSessionFingerprint(session.creationParams);
                return { attached: true, servers: names };
            } catch {
                await agent.teardownSession(params.sessionId);
                throw RequestError.internalError(undefined, "Could not attach the authorized MCP servers");
            }
        })
`))
