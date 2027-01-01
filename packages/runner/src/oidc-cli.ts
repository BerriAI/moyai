/**
 * moyai-oidc: workload identity CLI available on PATH inside Moyai sandboxes.
 *
 * `moyai-oidc token --audience <aud>` prints a short-lived identity JWT signed
 * by this deployment's Moyai server. `moyai-oidc aws-credential-process
 * --role-arn <arn>` exchanges one with AWS STS AssumeRoleWithWebIdentity and
 * prints AWS credential_process JSON. Both read the per-turn grant file the
 * runner maintains at $MOYAI_OIDC_GRANT_FILE; tokens are only issued while the
 * session's current turn is active.
 */
import { readFileSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { WORKLOAD_IDENTITY_DENIALS } from "@moyai/shared"

export const GRANT_FILE_ENV = "MOYAI_OIDC_GRANT_FILE"
export const DEFAULT_AWS_AUDIENCE = "sts.amazonaws.com"

export interface WorkloadIdentityGrant {
  url: string
  capability: string
  expiresAt: number
}

export class CliError extends Error {}

const USAGE = `Usage:
  moyai-oidc token --audience <audience> [--subject-keys "user_id session_id"]
  moyai-oidc aws-credential-process --role-arn <arn> [--audience ${DEFAULT_AWS_AUDIENCE}]
      [--session-name moyai] [--duration-seconds 3600] [--region <region>]
      [--subject-keys "user_id"]

Prints a workload identity token, or AWS credential_process JSON for use in
~/.aws/config:  credential_process = moyai-oidc aws-credential-process --role-arn <arn>`

export function parseFlags(argv: readonly string[], allowed: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith("--")) throw new CliError(`Unexpected argument: ${arg}\n\n${USAGE}`)
    const name = arg.slice(2)
    if (!allowed.includes(name)) throw new CliError(`Unknown option: ${arg}\n\n${USAGE}`)
    const value = argv[++i]
    if (value === undefined) throw new CliError(`Missing value for ${arg}`)
    flags[name] = value
  }
  return flags
}

export function parseSubjectKeys(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const keys = raw.trim().split(/\s+/).filter(Boolean)
  if (keys.length === 0) throw new CliError("--subject-keys needs at least one claim name")
  return keys
}

export function readGrant(env: Record<string, string | undefined> = process.env): WorkloadIdentityGrant {
  const file = env[GRANT_FILE_ENV]
  if (!file) throw new CliError("Workload identity is not enabled for this sandbox (set MOYAI_WORKLOAD_IDENTITY=true on the Moyai server).")
  let contents: string
  try {
    contents = readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError("Workload identity is not available right now: no turn is active in this session.")
    }
    throw new CliError("The workload identity grant file could not be read.")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch {
    throw new CliError("The workload identity grant file is invalid.")
  }
  if (parsed && typeof parsed === "object" && "denial" in parsed) {
    const { denial } = parsed
    if (denial === "not_session_owner" || denial === "unavailable_for_turn") {
      throw new CliError(WORKLOAD_IDENTITY_DENIALS[denial])
    }
  }
  const grant = parsed as WorkloadIdentityGrant
  if (typeof grant?.url !== "string" || typeof grant?.capability !== "string") {
    throw new CliError("The workload identity grant file is invalid.")
  }
  return grant
}

export async function fetchIdentityToken(
  grant: WorkloadIdentityGrant,
  audience: string,
  subjectKeys?: string[],
  fetcher: typeof fetch = fetch,
): Promise<string> {
  let response: Response
  try {
    response = await fetcher(grant.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capability: grant.capability, audience, ...(subjectKeys ? { subjectKeys } : {}) }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    })
  } catch {
    throw new CliError("The Moyai server could not be reached to mint an identity token.")
  }
  const body = await response.json().catch(() => null) as { token?: unknown; error?: unknown } | null
  if (!response.ok || typeof body?.token !== "string") {
    const reason = typeof body?.error === "string" ? body.error : `status ${response.status}`
    throw new CliError(`Identity token request failed: ${reason}`)
  }
  return body.token
}

export function stsEndpoint(region?: string, override?: string): string {
  if (override) return override
  if (!region) return "https://sts.amazonaws.com/"
  if (!/^[a-z0-9-]{1,32}$/.test(region)) throw new CliError(`Invalid AWS region: ${region}`)
  const suffix = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"
  return `https://sts.${region}.${suffix}/`
}

export function buildStsBody(options: {
  roleArn: string
  token: string
  sessionName: string
  durationSeconds: number
}): URLSearchParams {
  if (!/^arn:[a-zA-Z-]+:iam::\d{12}:role\/[\w+=,.@/-]+$/.test(options.roleArn)) {
    throw new CliError(`Invalid IAM role ARN: ${options.roleArn}`)
  }
  if (!/^[\w+=,.@-]{2,64}$/.test(options.sessionName)) throw new CliError(`Invalid --session-name: ${options.sessionName}`)
  if (!Number.isInteger(options.durationSeconds) || options.durationSeconds < 900 || options.durationSeconds > 43200) {
    throw new CliError("--duration-seconds must be an integer between 900 and 43200")
  }
  return new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: options.roleArn,
    RoleSessionName: options.sessionName,
    WebIdentityToken: options.token,
    DurationSeconds: String(options.durationSeconds),
  })
}

interface StsCredentials {
  AccessKeyId: string
  SecretAccessKey: string
  SessionToken: string
  Expiration: number | string
}

/** STS is an XML query API; JSON is only parsed for deployments whose endpoint honors the Accept header. */
export function parseStsCredentials(body: string): StsCredentials {
  const text = body.trimStart()
  if (text.startsWith("<")) {
    const element = (name: string) => new RegExp(`<${name}>([^<]+)</${name}>`).exec(text)?.[1]
    const credentials = {
      AccessKeyId: element("AccessKeyId"),
      SecretAccessKey: element("SecretAccessKey"),
      SessionToken: element("SessionToken"),
      Expiration: element("Expiration"),
    }
    if (!credentials.AccessKeyId || !credentials.SecretAccessKey || !credentials.SessionToken || !credentials.Expiration) {
      throw new CliError("AWS STS returned an unexpected response.")
    }
    return credentials as StsCredentials
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CliError("AWS STS returned an unexpected response.")
  }
  const credentials = (parsed as {
    AssumeRoleWithWebIdentityResponse?: { AssumeRoleWithWebIdentityResult?: { Credentials?: StsCredentials } }
  })?.AssumeRoleWithWebIdentityResponse?.AssumeRoleWithWebIdentityResult?.Credentials
  if (!credentials || typeof credentials.AccessKeyId !== "string" || typeof credentials.SecretAccessKey !== "string"
    || typeof credentials.SessionToken !== "string") {
    throw new CliError("AWS STS returned an unexpected response.")
  }
  return credentials
}

export function credentialProcessOutput(credentials: StsCredentials): string {
  const expiration = typeof credentials.Expiration === "number"
    ? new Date(credentials.Expiration * 1000).toISOString()
    : credentials.Expiration
  return JSON.stringify({
    Version: 1,
    AccessKeyId: credentials.AccessKeyId,
    SecretAccessKey: credentials.SecretAccessKey,
    SessionToken: credentials.SessionToken,
    Expiration: expiration,
  })
}

export async function assumeRoleWithWebIdentity(
  endpoint: string,
  body: URLSearchParams,
  fetcher: typeof fetch = fetch,
): Promise<StsCredentials> {
  let response: Response
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    })
  } catch {
    throw new CliError("AWS STS could not be reached.")
  }
  const text = await response.text().catch(() => "")
  if (!response.ok) {
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
      ?? /"Code"\s*:\s*"([^"]+)"/.exec(text)?.[1]
    throw new CliError(`AWS STS rejected the request (${code ?? `status ${response.status}`}). Check the role's trust policy for this Moyai deployment's OIDC provider.`)
  }
  return parseStsCredentials(text)
}

export async function run(argv: readonly string[], fetcher: typeof fetch = fetch, env = process.env): Promise<string> {
  const [command, ...rest] = argv
  if (command === "token") {
    const flags = parseFlags(rest, ["audience", "subject-keys"])
    if (!flags.audience) throw new CliError(`--audience is required\n\n${USAGE}`)
    return fetchIdentityToken(readGrant(env), flags.audience, parseSubjectKeys(flags["subject-keys"]), fetcher)
  }
  if (command === "aws-credential-process") {
    const flags = parseFlags(rest, ["role-arn", "audience", "session-name", "duration-seconds", "region", "subject-keys", "sts-endpoint"])
    if (!flags["role-arn"]) throw new CliError(`--role-arn is required\n\n${USAGE}`)
    const duration = flags["duration-seconds"] ?? "3600"
    if (!/^\d{1,6}$/.test(duration)) throw new CliError("--duration-seconds must be an integer between 900 and 43200")
    const token = await fetchIdentityToken(
      readGrant(env), flags.audience ?? DEFAULT_AWS_AUDIENCE, parseSubjectKeys(flags["subject-keys"]), fetcher,
    )
    const body = buildStsBody({
      roleArn: flags["role-arn"],
      token,
      sessionName: flags["session-name"] ?? "moyai",
      durationSeconds: Number(duration),
    })
    const credentials = await assumeRoleWithWebIdentity(stsEndpoint(flags.region, flags["sts-endpoint"]), body, fetcher)
    return credentialProcessOutput(credentials)
  }
  throw new CliError(USAGE)
}

function isMain(): boolean {
  if (!process.argv[1]) return false
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
  } catch {
    return false
  }
}

if (isMain()) {
  run(process.argv.slice(2)).then(output => {
    process.stdout.write(output + "\n")
  }, (error: unknown) => {
    process.stderr.write(`${error instanceof CliError ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
