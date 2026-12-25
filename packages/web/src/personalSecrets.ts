/** `hosts` has the secrets that Moyai sends only to one host. */
export type SavedSecrets = { names: string[]; hosts: Record<string, string> }

export function personalSecretsLoader(
  load: () => Promise<SavedSecrets>,
  update: (saved: SavedSecrets) => void,
  failed: () => void,
) {
  let revision = 0
  return {
    invalidate() { revision++ },
    async reload() {
      const request = ++revision
      try {
        const saved = await load()
        if (request === revision) update(saved)
      } catch {
        if (request === revision) failed()
      }
    },
  }
}

export async function savePersonalSecret(
  changeSecret: () => Promise<unknown>,
  reset?: () => void,
  reload?: () => Promise<void>,
) {
  await changeSecret()
  reset?.()
  await reload?.()
}
