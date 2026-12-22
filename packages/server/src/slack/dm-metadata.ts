export const dmSessionMetadata = "moyai_session"

export function dmSessionTag(channel: string, threadTs: string | undefined, sessionId?: string) {
  if ((!/^[DUW]/.test(channel) && channel !== "dm") || threadTs || !sessionId) return {}
  return { metadata: { event_type: dmSessionMetadata, event_payload: { session_id: sessionId } } }
}
