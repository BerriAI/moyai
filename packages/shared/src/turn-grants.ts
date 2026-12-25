import { z } from "zod"

// TODO: Delete this file once no sandbox or server from before `gitRelay` and `gitHubApiRelay`
// can still be running. A session's sandbox can outlive several server upgrades, and until
// then the two sides may only agree on these environment names.
const envNames = { gitRelay: "MOYAI_GIT_READ_RELAY", gitHubApiRelay: "MOYAI_GITHUB_API_RELAY" } as const

/** Repeats the GitHub grants where an older runner looks for them. */
export function withGrantsInEnv<T extends { env?: Record<string, string>; gitRelay?: object; gitHubApiRelay?: object }>(
  wire: T,
): T & { env: Record<string, string> } {
  const copies = Object.entries(envNames).flatMap(([field, name]) => {
    const grant = wire[field as keyof typeof envNames]
    return grant ? [[name, JSON.stringify(grant)]] : []
  })
  return { ...wire, env: { ...wire.env, ...Object.fromEntries(copies) } }
}

const EnvCarrier = z.looseObject({ env: z.record(z.string(), z.unknown()) })

function parsed(text: unknown): unknown {
  try {
    return JSON.parse(String(text))
  } catch {
    return null
  }
}

/** Takes the grants out of `env`, so that nothing hands them to the agent. An older server sends them only there. */
export function withoutGrantsInEnv(body: unknown): unknown {
  const carrier = EnvCarrier.safeParse(body)
  if (!carrier.success) return body
  const env = { ...carrier.data.env }
  const grants: Record<string, unknown> = {}
  for (const [field, name] of Object.entries(envNames)) {
    if (env[name] && carrier.data[field] === undefined) grants[field] = parsed(env[name])
    delete env[name]
  }
  return { ...carrier.data, ...grants, env }
}
