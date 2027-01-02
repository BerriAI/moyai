import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { agentDirectoryMode, agentFileMode, agentIsolation } from "./agent-isolation.js"
import { harnessForCommand } from "./harness-launch.js"

// What a harness needs to know about the turn it is started for.
export type HarnessSpawnContext = {
  model: string
  gateway: string
  gatewayKey: string
  // The gateway is Moyai's own, not a provider the caller pointed the turn at.
  moyaiGateway: boolean
  // The runner's relay sits between the harness and the gateway.
  relay: boolean
  // Tools need approval before they run.
  ask: boolean
  // The environment the turn supplied, before the runner's own variables.
  overrides: NodeJS.ProcessEnv
}

// A generated config directory a prewarmed process reads its gateway and model from.
// The bridge removes the directory when the process is disposed.
export type HarnessProfile = {
  directory: string
  gatewayUrl: string
  // The model option the harness reports once it has read the profile.
  selection: string
  env: NodeJS.ProcessEnv
}

type HarnessSpawn = {
  // Returns the spawn environment for this harness, given the one every harness gets.
  env?: (env: NodeJS.ProcessEnv, context: HarnessSpawnContext) => NodeJS.ProcessEnv
  // Called for a process started before any turn, with the environment it would be spawned with.
  prewarmProfile?: (env: NodeJS.ProcessEnv, model: string, gatewayUrl: string) => HarnessProfile | undefined
  // Variables that follow the harness id a turn names, whatever command it launches, and that
  // a harness keeping its own sign-in gets too.
  idEnv?: (env: NodeJS.ProcessEnv, context: HarnessIdContext) => NodeJS.ProcessEnv
}

type HarnessIdContext = {
  // The gateway is Moyai's own, not a provider the caller pointed the turn at.
  moyaiGateway: boolean
  // The harness keeps its own sign-in, provider and model.
  localHarnessAuth: boolean
}

// Claude Code holds the first model request this long while MCP servers connect. It covers
// Moyai's own servers; a slower gateway keeps connecting while the model works, and
// Claude Code tells the model to search for those tools.
export const DEFAULT_MCP_STARTUP_WAIT_MS = "500"

function isClaudeModel(model: string) {
  return /^anthropic\/|(?:^|[/.])claude-/i.test(model)
}

export function codexContextConfig(configJson: string | undefined, model: string) {
  if (!isClaudeModel(model)) return configJson
  const config = JSON.parse(configJson || "{}")
  if (config?.model_context_window != null && config?.model_auto_compact_token_limit != null) return configJson
  const window = config?.model_context_window ?? 200_000
  return JSON.stringify({
    ...config,
    model_context_window: window,
    model_auto_compact_token_limit: config?.model_auto_compact_token_limit ?? Math.floor(window * 0.85),
  })
}

// OpenCode addresses models as "<provider>/<model>"; route every turn through one
// OpenAI-compatible provider on the gateway. The key is read from the spawn env.
const OPENCODE_PROVIDER = "moyai"
export function openCodeModelId(model: string) {
  return `${OPENCODE_PROVIDER}/${model}`
}

// A supplied config replaces ours and may not define the selected model.
export function usesOpenCodeConfig(command: string, overrides: NodeJS.ProcessEnv) {
  return command === "opencode" && !overrides.OPENCODE_CONFIG_CONTENT && !process.env.OPENCODE_CONFIG_CONTENT
}

// pi-acp advertises mcpCapabilities.http as false, yet Pi reads the turn's servers from the
// generated agent directory's mcp.json, so MCP guidance and the reply check must count it.
export function receivesHttpMcp(entry: { capabilities?: { mcpCapabilities?: { http?: boolean } }; piAgentDirectory?: string }): boolean {
  return Boolean(entry.capabilities?.mcpCapabilities?.http || entry.piAgentDirectory)
}

// OpenCode 2 holds session/new and session/resume until every MCP server passed over ACP has
// connected, about 30 s for one that never answers, which outlasts the runner's setup timeout.
// Servers in its own config connect afterwards without holding the session, so the turn's
// servers go there as the relay's loopback routes. The relay keeps their credentials.
export function withOpenCodeMcp<T extends NodeJS.ProcessEnv>(env: T, servers: Array<{ name: string, url?: string }>): T {
  if (!servers.length || !env.OPENCODE_CONFIG_CONTENT) return env
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT)
  const remote = Object.fromEntries(servers.flatMap(server => server.url ? [[server.name, { type: "remote", url: server.url }]] : []))
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, mcp: { ...config.mcp, servers: { ...config.mcp?.servers, ...remote } } }) }
}

// OpenCode allows shell commands and edits by default, so ask mode has to require approval.
// Later rules win: everything asks except reading and searching non-secret files.
const OPENCODE_ASK_PERMISSIONS = [
  { action: "*", resource: "*", effect: "ask" },
  ...["read", "glob", "grep", "skill"].map(action => ({ action, resource: "*", effect: "allow" })),
  ...["*.env", "*.env.*"].map(resource => ({ action: "read", resource, effect: "ask" })),
]

// Agent rules override global ones, and a repository's opencode.json can set them or pick its own
// default agent. So each built-in agent gets the ask rules too, and the default agent is fixed here.
// The caller's ask and deny rules go last so they still win.
function withOpenCodeAskRules(config: Record<string, unknown>) {
  const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>
  const stricter = (permissions: unknown) => [...OPENCODE_ASK_PERMISSIONS,
    ...(Array.isArray(permissions) ? permissions : []).filter(rule => rule?.effect !== "allow")]
  const defaultAgent = typeof config.default_agent === "string" && config.default_agent ? config.default_agent : "build"
  const agents: Record<string, unknown> = { build: {}, plan: {}, general: {}, explore: {}, [defaultAgent]: {}, ...record(config.agents) }
  return {
    ...config, default_agent: defaultAgent, permissions: stricter(config.permissions),
    agents: Object.fromEntries(Object.entries(agents).map(([name, agent]) =>
      [name, { ...record(agent), permissions: stricter(record(agent).permissions) }])),
  }
}

function openCodeConfig(model: string, ask: boolean, supplied?: string) {
  if (supplied) {
    let config: Record<string, unknown> | null
    try { config = JSON.parse(supplied) } catch { config = null }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("OPENCODE_CONFIG_CONTENT must be a JSON object when tools require approval")
    }
    return JSON.stringify(withOpenCodeAskRules(config))
  }
  const config = {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    providers: {
      [OPENCODE_PROVIDER]: {
        package: "@opencode/ai/providers/openai-compatible",
        name: "Moyai",
        settings: { baseURL: "${OPENAI_BASE_URL}", apiKey: "{env:OPENAI_API_KEY}" },
        models: { [model]: { name: model } },
      },
    },
    model: openCodeModelId(model),
    // OpenCode lists websearch whenever a search provider exists, but a call needs one chosen in
    // its TUI. A headless session has no chooser, so every call fails: leave the tool out.
    websearch: false,
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: OPENCODE_PROVIDER, effect: "allow" },
    ],
  }
  return JSON.stringify(ask ? withOpenCodeAskRules(config) : config)
}

// Pi has no inline config, so each spawn reads one gateway provider with exactly the
// selected model from its own generated agent directory, removed when the process is
// disposed. Pi lists a built-in provider whenever its API key is set, so the gateway key
// moves to a Pi-only variable and the provider keys are removed. Sessions stay in ~/.pi.
const PI_PROVIDER = "moyai"
const PI_AGENT_DIRECTORY_PREFIX = "moyai-pi-"
export function piModelId(model: string) {
  return `${PI_PROVIDER}/${model}`
}

// Every variable Pi 1.10 reads as a built-in provider credential (pi-ai env-api-keys.ts),
// plus Moyai's CODEX_API_KEY. Ambient cloud credentials (AWS_*, GOOGLE_APPLICATION_CREDENTIALS,
// GOOGLE_CLOUD_PROJECT) stay because shell tools need them, so Bedrock and Vertex ADC can
// still surface as providers in a sandbox that carries them.
const PI_PROVIDER_KEY_VARS = [
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "GEMINI_API_KEY",
  "CODEX_API_KEY", "AI_GATEWAY_API_KEY", "ANT_LING_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "AZURE_OPENAI_API_KEY",
  "BASETEN_API_KEY", "CEREBRAS_API_KEY", "CLOUDFLARE_API_KEY", "COPILOT_GITHUB_TOKEN", "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY", "GOOGLE_CLOUD_API_KEY", "GROQ_API_KEY", "HF_TOKEN", "KIMI_API_KEY", "META_API_KEY",
  "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY", "MISTRAL_API_KEY", "MOONSHOT_API_KEY", "NVIDIA_API_KEY",
  "OPENCODE_API_KEY", "OPENROUTER_API_KEY", "QWEN_TOKEN_PLAN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "RADIUS_API_KEY", "TOGETHER_API_KEY", "TYPESAFE_API_KEY", "XAI_API_KEY",
  "XIAOMI_API_KEY", "XIAOMI_TOKEN_PLAN_AMS_API_KEY", "XIAOMI_TOKEN_PLAN_CN_API_KEY", "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "ZAI_API_KEY", "ZAI_CODING_CN_API_KEY",
]

function piEnvironment(env: NodeJS.ProcessEnv, model: string, gateway: string, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (overrides.PI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR) return env
  const rest = { ...env }
  for (const name of PI_PROVIDER_KEY_VARS) delete rest[name]
  return { ...rest, MOYAI_PI_API_KEY: env.OPENAI_API_KEY, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: piAgentDirectory(model, gateway) }
}

function piAgentDirectory(model: string, gateway: string) {
  const directory = mkdtempSync(join(tmpdir(), PI_AGENT_DIRECTORY_PREFIX))
  try {
    // Pi takes lock files beside its config, so the isolated agent group needs write access.
    chmodSync(directory, agentIsolation ? 0o770 : 0o700)
    // Claude can think for minutes before its first visible token. Chat completions sends nothing
    // until then, so a load balancer's idle timeout answers 504. Messages streams from the start.
    // Pi's Anthropic client appends /v1/messages itself.
    const endpoint = isClaudeModel(model)
      ? { baseUrl: gateway.replace(/\/v1\/?$/, ""), api: "anthropic-messages" }
      : { baseUrl: gateway, api: "openai-completions" }
    writeFileSync(join(directory, "models.json"), JSON.stringify({
      providers: {
        [PI_PROVIDER]: {
          name: "Moyai", ...endpoint, apiKey: "$MOYAI_PI_API_KEY",
          models: [{ id: model, name: model }],
        },
      },
    }), { mode: agentFileMode })
    writeFileSync(join(directory, "settings.json"), JSON.stringify({
      defaultProvider: PI_PROVIDER, defaultModel: model, quietStartup: true,
      sessionDir: "~/.pi/agent/sessions", defaultProjectTrust: "never",
    }), { mode: agentFileMode })
    return directory
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

export function generatedPiAgentDirectory(env: NodeJS.ProcessEnv) {
  const directory = env.PI_CODING_AGENT_DIR
  return directory && dirname(directory) === tmpdir() && basename(directory).startsWith(PI_AGENT_DIRECTORY_PREFIX)
    ? directory : undefined
}

// A prewarmed Hermes reads its gateway route and model from a generated managed directory,
// unless the deployment already manages Hermes.
function hermesRelayProfile(env: NodeJS.ProcessEnv, model: string, gatewayUrl: string): HarnessProfile | undefined {
  if (env.HERMES_MANAGED_DIR || existsSync("/etc/hermes")) return
  const directory = mkdtempSync(join(tmpdir(), "moyai-hermes-route-"))
  const name = `moyai-${randomUUID()}`
  const provider = `custom:${name}`
  try {
    chmodSync(directory, agentDirectoryMode)
    writeFileSync(join(directory, "config.yaml"), JSON.stringify({
      providers: { [name]: { base_url: gatewayUrl, api_mode: "chat_completions" } },
      model: { provider, default: model, base_url: gatewayUrl, api_mode: "chat_completions" },
    }), { mode: agentFileMode })
    return { directory, gatewayUrl, selection: `${provider}:${model}`, env: { HERMES_MANAGED_DIR: directory } }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

// What starting each built-in harness takes beyond its command line, keyed by its id in harnesses.json.
const SPAWN: Record<string, HarnessSpawn> = {
  "claude-code": {
    idEnv: (env, { moyaiGateway, localHarnessAuth }) =>
      (localHarnessAuth || moyaiGateway) && env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === undefined
        ? { ...env, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: DEFAULT_MCP_STARTUP_WAIT_MS } : env,
  },
  codex: {
    env: (env, { model, moyaiGateway, relay }) => {
      if (moyaiGateway) env.CODEX_CONFIG = codexContextConfig(env.CODEX_CONFIG, model)
      if (relay && process.env.MOYAI_CODEX_BUILTIN_CATALOG) {
        const config = JSON.parse(env.CODEX_CONFIG || "{}")
        // Keep the app-server catalog fixed when the authenticated model list arrives.
        env.CODEX_CONFIG = JSON.stringify({
          ...config, model_catalog_json: config?.model_catalog_json ?? process.env.MOYAI_CODEX_BUILTIN_CATALOG,
        })
      }
      return env
    },
  },
  hermes: {
    env: (env, { gateway, moyaiGateway }) => moyaiGateway ? { ...env, CUSTOM_BASE_URL: gateway } : env,
    prewarmProfile: hermesRelayProfile,
  },
  antigravity: {
    env: (env, { gateway, relay }) => relay ? { ...env, GOOGLE_GEMINI_BASE_URL: gateway.slice(0, -3) } : env,
  },
  opencode: {
    // OpenCode runs on one gateway provider with exactly the selected model;
    // a caller-supplied config still takes precedence.
    // Asking for approval still applies to a caller's config.
    env: (env, { model, ask, overrides }) => {
      const supplied = overrides.OPENCODE_CONFIG_CONTENT || process.env.OPENCODE_CONFIG_CONTENT
      return ask || !supplied ? { ...env, OPENCODE_CONFIG_CONTENT: openCodeConfig(model, ask, supplied) } : env
    },
  },
  pi: {
    env: (env, { model, gateway, overrides }) => piEnvironment(env, model, gateway, overrides),
  },
  copilot: {
    // Copilot CLI's bring-your-own-provider mode replaces GitHub's model routing with the
    // gateway, so it needs no Copilot subscription or GitHub sign-in to run a model.
    env: (env, { model, gateway, gatewayKey }) =>
      ({ ...env, COPILOT_PROVIDER_BASE_URL: gateway, COPILOT_PROVIDER_BEARER_TOKEN: gatewayKey, COPILOT_MODEL: model }),
  },
}
export const HARNESS_SPAWN_IDS = Object.keys(SPAWN)

function spawnFor(command: string): HarnessSpawn | undefined {
  const id = harnessForCommand(command)?.id
  return id !== undefined && Object.hasOwn(SPAWN, id) ? SPAWN[id] : undefined
}

/**
 * The environment with the variables the turn's harness id brings. A turn's id and command can
 * disagree, and these have always followed the id, so this does not look the command up.
 */
export function harnessIdEnvironment(harnessId: string, env: NodeJS.ProcessEnv, context: HarnessIdContext): NodeJS.ProcessEnv {
  return (Object.hasOwn(SPAWN, harnessId) ? SPAWN[harnessId].idEnv?.(env, context) : undefined) ?? env
}

/** The environment the harness this command launches starts with, given the one every harness gets. */
export function harnessSpawnEnvironment(command: string, env: NodeJS.ProcessEnv, context: HarnessSpawnContext): NodeJS.ProcessEnv {
  return spawnFor(command)?.env?.(env, context) ?? env
}

/** The generated profile a prewarmed process of this command reads, when its harness needs one. */
export function harnessPrewarmProfile(command: string, env: NodeJS.ProcessEnv, model: string, gatewayUrl: string): HarnessProfile | undefined {
  return spawnFor(command)?.prewarmProfile?.(env, model, gatewayUrl)
}
