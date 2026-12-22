import { useLoad } from "./ManagementUI"

/** A gateway catalog read, cached under `name` and `id`. It is read while `open`, and again each time it opens. */
export function useMcpCatalog<Id extends string | undefined, T>(
  name: string, list: (signal: AbortSignal, id: Id) => Promise<T>, id: Id, open = true,
) {
  const { data, error, refresh } = useLoad([name, id ?? null], signal => list(signal, id), { enabled: open })
  return { data, error, refresh }
}
