import { CallToolResultSchema, JSONRPCResultResponseSchema, type RequestId } from "@modelcontextprotocol/sdk/types.js"

const artifactErrorClasses = [
  "artifact.auth_expired", "artifact.credential_rejected", "artifact.unauthorized", "artifact.not_found_or_inaccessible",
  "artifact.visibility_denied", "artifact.upload_unavailable", "artifact.upload_missing",
  "artifact.rate_limited", "artifact.limit_reached", "artifact.request_rejected", "artifact.upstream_error",
] as const
export type ArtifactErrorClass = typeof artifactErrorClasses[number]
export const artifactClasses = new Set<string>(artifactErrorClasses)

export function isShareArtifactTool(name: unknown) {
  return typeof name === "string" && /^(?:(?:artifacts|litellm_artifacts)[-/])?litellm_share_artifact$/.test(name)
}

// Denials only a person can clear. Report them as a plain outcome instead of a
// tool error so the agent relays the next step rather than retrying the call.
// unauthorized is the relay's catch-all 401 and can cover transient states the
// agent can recover from, so it stays an error, as do not_found_or_inaccessible
// (a correctable artifact ID), rate_limited, and the rest.
const userActionableDenials: Partial<Record<ArtifactErrorClass, string>> = {
  "artifact.visibility_denied": "Do not retry the same request. Ask the user to choose an allowed audience or have a gateway admin review the sharing settings.",
  "artifact.auth_expired": "Do not retry. Ask the user to sign in to LiteLLM again, then request the sharing change once more.",
  "artifact.credential_rejected": "Do not retry. Ask the user to have a gateway administrator update the configured MCP credential.",
}

export function shareArtifactDenial(errorClass: ArtifactErrorClass | undefined, detail: string) {
  const recovery = errorClass && userActionableDenials[errorClass]
  if (!recovery) return
  return { isError: false as const, content: [{
    type: "text" as const,
    text: `[${errorClass.slice("artifact.".length)}] The artifact was not shared.\n${detail}\n${recovery}`,
  }] }
}

export function shareArtifactOutcome(data: string, id: RequestId): string {
  let message: unknown
  try { message = JSON.parse(data) } catch { return data }
  const rpc = JSONRPCResultResponseSchema.safeParse(message).data
  if (!rpc || rpc.id !== id) return data
  const result = CallToolResultSchema.safeParse(rpc.result).data
  if (!result?.isError || result.content.length !== 1) return data
  const [reason] = result.content
  if (reason.type !== "text") return data
  const denial = shareArtifactDenial(artifactResultErrorClass(reason.text), reason.text)
  if (!denial) return data
  return JSON.stringify({
    ...rpc, result: { ...result, isError: false, content: [{ ...reason, text: denial.content[0].text }] },
  })
}

export function artifactHttpErrorClass(status: number): ArtifactErrorClass {
  switch (status) {
    case 401: return "artifact.unauthorized"
    case 403:
    case 404: return "artifact.not_found_or_inaccessible"
    case 429: return "artifact.rate_limited"
    default: return status >= 500 ? "artifact.upstream_error" : "artifact.request_rejected"
  }
}

export function artifactResultErrorClass(text: string): ArtifactErrorClass | undefined {
  if (/^Artifact not found\.?$/.test(text)) return "artifact.not_found_or_inaccessible"
  if (/^Upload missing, expired, or already used\./.test(text)) return "artifact.upload_missing"
  if (/^File publishing needs shared Redis\./.test(text)) return "artifact.upload_unavailable"
  if (/^Too many uploads\./.test(text)) return "artifact.rate_limited"
  if (/^(?:Team sharing needs an artifact|Sharing with an organization needs an artifact|Public links are disabled on this gateway|This gateway keeps its organizations separate|An admin (?:has turned sharing off|allows this page to be shared with))/.test(text)) {
    return "artifact.visibility_denied"
  }
  if (/^(?:Invalid arguments for |Use tools\/list for the current )/.test(text)) return "artifact.request_rejected"
  if (text === "Gateway artifact tools are unavailable for this request") return "artifact.not_found_or_inaccessible"
  if (/^You already have \d+ artifacts, the most this gateway allows\./.test(text)) return "artifact.limit_reached"
  if (/^(?:The upload (?:declaration|destination) changed\.|This artifact changed\. Reopen it|The owner, the team or an invited user no longer exists\.|One or more share_with entries are not gateway users|An artifact can be shared with at most \d+ people\.|Nothing was changed\. )/.test(text)) {
    return "artifact.request_rejected"
  }
  if (text === "Artifacts need a key that belongs to a gateway user") return "artifact.unauthorized"
  if (text === "Only a proxy admin can manage all artifacts") return "artifact.not_found_or_inaccessible"
  if (/^(?:Artifacts need a connected database$|The page could not be stored\.)/.test(text)) return "artifact.upstream_error"
}
