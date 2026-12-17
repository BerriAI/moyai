export type Appearance = "light" | "dark"

const storageKey = "commit-appearance"
const changeEvent = "commit:appearance-change"

let preference: Appearance | undefined

function savedAppearance(): Appearance | undefined {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved === "dark" || saved === "light") return saved
  } catch { /* Use the device theme when storage is unavailable. */ }
}

export function currentAppearance(): Appearance {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark"
}

function applyAppearance(appearance: Appearance) {
  const root = document.documentElement
  root.dataset.theme = appearance
  root.classList.toggle("dark", appearance === "dark")
  root.style.colorScheme = appearance
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", appearance)
  const canvas = getComputedStyle(root).getPropertyValue("--ui-canvas").trim()
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", canvas || (appearance === "light" ? "#ffffff" : "#191a1d"))
  window.dispatchEvent(new Event(changeEvent))
}

export function initializeAppearance() {
  const system = matchMedia("(prefers-color-scheme: dark)")
  const sync = () => applyAppearance(preference ?? (system.matches ? "dark" : "light"))
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey && event.key !== null) return
    try { if (event.storageArea !== localStorage) return } catch { return }
    preference = savedAppearance()
    sync()
  }
  preference = savedAppearance()
  sync()
  system.addEventListener("change", sync)
  window.addEventListener("storage", onStorage)
  return () => {
    system.removeEventListener("change", sync)
    window.removeEventListener("storage", onStorage)
  }
}

export function setAppearance(appearance: Appearance) {
  preference = appearance
  applyAppearance(appearance)
  try { localStorage.setItem(storageKey, appearance) } catch { /* Keep the choice for this page when storage is unavailable. */ }
}

export function subscribeAppearance(onChange: () => void) {
  window.addEventListener(changeEvent, onChange)
  return () => window.removeEventListener(changeEvent, onChange)
}
