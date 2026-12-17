import type { ModelPreference } from "./v2-api"

export function createModelPreferenceSaver(
  accountId: string,
  savedVersion: number,
  save: (accountId: string, preference: ModelPreference) => Promise<{ version: number }>,
  onChange: (modelId: string) => void,
  onError: () => void,
) {
  const key = `moyai:model-preference:${accountId}`
  let latest = savedVersion

  function cached(): ModelPreference | undefined {
    try {
      const { modelId, version } = JSON.parse(window.localStorage.getItem(key) ?? "{}")
      if (typeof modelId === "string" && modelId.trim() && modelId.length <= 512 &&
        Number.isSafeInteger(version) && version > 0 && version <= Date.now() + 300_000) {
        return { modelId, version }
      }
    } catch { /* Storage may be disabled or contain an older format. */ }
  }

  async function persist(choice: ModelPreference, live = false) {
    try {
      const saved = await save(accountId, choice)
      // Slack or a device whose clock runs ahead saved a higher version first. This pick is newer.
      if (live && saved.version > choice.version && choice.version === Math.max(latest, cached()?.version ?? 0)) {
        latest = saved.version
        await pick(choice.modelId)
      }
    } catch {
      if (choice.version === latest) onError()
    }
  }

  function pick(modelId: string) {
    // Order at selection time, even for two clicks in one millisecond or a tab
    // that hasn't received its storage event yet. Never wait on an earlier PUT.
    latest = Math.max(Date.now(), latest + 1, (cached()?.version ?? 0) + 1)
    const choice = { modelId, version: latest }
    try { window.localStorage.setItem(key, JSON.stringify(choice)) } catch { /* Still start the keepalive request. */ }
    onChange(modelId)
    return persist(choice, true)
  }

  function subscribe() {
    function sync() {
      const choice = cached()
      if (!choice || choice.version <= latest) return
      latest = choice.version
      onChange(choice.modelId)
      return choice
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) sync()
    }
    window.addEventListener("storage", onStorage)
    // Only picks write the cache. A late response can't clear a newer intent.
    // Replay an interrupted request with its original version on the next visit.
    const pending = sync()
    if (pending) void persist(pending)
    return () => window.removeEventListener("storage", onStorage)
  }

  return { pick, subscribe }
}
