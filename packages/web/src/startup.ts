export async function runStartupFetches(
  modelBranch: Promise<unknown>,
  sessionBranch: Promise<unknown>,
  onModelError: (err: Error) => void,
  onSessionError: (err: Error) => void,
): Promise<void> {
  await Promise.all([
    modelBranch.catch(onModelError),
    sessionBranch.catch(onSessionError),
  ])
}
