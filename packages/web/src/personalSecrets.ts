export function personalSecretNamesLoader(
  load: () => Promise<{ names: string[] }>,
  update: (names: string[]) => void,
  failed: () => void,
) {
  let revision = 0
  return {
    invalidate() { revision++ },
    async reload() {
      const request = ++revision
      try {
        const { names } = await load()
        if (request === revision) update(names)
      } catch {
        if (request === revision) failed()
      }
    },
  }
}

export async function savePersonalSecret(
  changeSecret: (name: string, value: string | null) => Promise<unknown>,
  name: string,
  value: string | null,
  reset?: () => void,
  reload?: () => Promise<void>,
) {
  await changeSecret(name, value)
  reset?.()
  await reload?.()
}
