export type UpstreamRequestHook = () => AbortSignal | { signal: AbortSignal; finish: () => void } | void

export async function withUpstreamRequest<T>(
  operation: (signal?: AbortSignal | null) => Promise<T>,
  signal?: AbortSignal | null,
  beforeRequest?: UpstreamRequestHook,
): Promise<T> {
  const attempt = beforeRequest?.()
  if (!attempt || attempt instanceof AbortSignal) return operation(attempt ?? signal)
  try {
    return await operation(attempt.signal)
  } finally {
    attempt.finish()
  }
}
