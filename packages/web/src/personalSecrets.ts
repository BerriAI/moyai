import { parseSecretHosts, type SavedSecret, type SecretType } from "@moyai/shared"

/** `secrets` is present when this deployment keeps real values out of the sandbox. */
export type SecretList = { names: string[]; secrets?: SavedSecret[] }

export const SECRET_TYPE_LABEL: Record<SecretType, string> = {
  token: "API key or token", database: "Database login", private_key: "SSH or private key",
  aws: "AWS key", password: "Website password", other: "Something else",
}

/** Reads the type and hosts from a form. An unset type lets the server work it out. */
export function secretSettings(data: FormData) {
  const hosts = parseSecretHosts(String(data.get("hosts") ?? ""))
  if (!hosts) throw new Error("Enter hosts like api.example.com or *.example.com, separated by commas.")
  const type = String(data.get("type") ?? "")
  return { hosts, ...(type ? { type: type as SecretType } : {}) }
}

export function personalSecretNamesLoader(
  load: () => Promise<SecretList>,
  update: (list: SecretList) => void,
  failed: () => void,
) {
  let revision = 0
  return {
    invalidate() { revision++ },
    async reload() {
      const request = ++revision
      try {
        const list = await load()
        if (request === revision) update(list)
      } catch {
        if (request === revision) failed()
      }
    },
  }
}

export async function savePersonalSecret(
  change: () => Promise<unknown>,
  reset?: () => void,
  reload?: () => Promise<void>,
) {
  await change()
  reset?.()
  await reload?.()
}
