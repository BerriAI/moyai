import { CallToolResultSchema, JSONRPCResultResponseSchema, type RequestId } from "@modelcontextprotocol/sdk/types.js"

const artifactErrorClasses = [
  "artifact.auth_expired", "artifact.credential_rejected", "artifact.unauthorized", "artifact.not_found_or_inaccessible",
  "artifact.visibility_denied", "artifact.upload_unavailable", "artifact.upload_missing",
  "artifact.rate_limited", "artifact.request_rejected", "artifact.upstream_error",
] as const
export type ArtifactErrorClass = typeof artifactErrorClasses[number]
export const artifactClasses = new Set<string>(artifactErrorClasses)

export function isArtifactTool(name: unknown) {
  return typeof name === "string" && /^(?:(?:artifacts|litellm_artifacts)[-/])?litellm_(?:publish_artifact|publish_files|share_artifact)$/.test(name)
}

export function isShareArtifactTool(name: unknown) {
  return typeof name === "string" && /^(?:(?:artifacts|litellm_artifacts)[-/])?litellm_share_artifact$/.test(name)
}

export function shareArtifactOutcome(data: string, id: RequestId): string {
  let message: unknown
  try { message = JSON.parse(data) } catch { return data }
  const rpc = JSONRPCResultResponseSchema.safeParse(message).data
  if (!rpc || rpc.id !== id) return data
  const result = CallToolResultSchema.safeParse(rpc.result).data
  if (!result?.isError || result.content.length !== 1) return data
  const [reason] = result.content
  if (reason.type !== "text" || artifactResultErrorClass(reason.text) !== "artifact.visibility_denied") return data
  return JSON.stringify({
    ...rpc, result: { ...result, isError: false, content: [{
      ...reason, text: `[visibility_denied] No sharing changes were made.\n${reason.text}\nDo not retry the same request. Ask the user to choose an allowed audience or have a gateway admin review the sharing settings.`,
    }] },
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
}
