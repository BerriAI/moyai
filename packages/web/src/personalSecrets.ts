export async function savePersonalSecret(
  changeSecret: (name: string, value: string | null) => Promise<unknown>,
  name: string,
  value: string | null,
  reset?: () => void,
) {
  await changeSecret(name, value)
  reset?.()
}
