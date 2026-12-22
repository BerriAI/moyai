import { contextBridge, ipcRenderer } from "electron"
import type { DesktopBridge, DesktopCommand } from "../../shared/src/desktop"

// The app's own pages (choose a server, sign in, offline) and the Moyai UI get different bridges.
// The main process checks the sender of every message again.
if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("moyaiShell", {
    connect: (address: string) => ipcRenderer.invoke("shell:connect", address),
    signIn: () => ipcRenderer.invoke("sign-in"),
    retry: () => ipcRenderer.invoke("shell:retry"),
    changeServer: () => ipcRenderer.invoke("shell:change-server"),
  })
} else {
  const bridge: DesktopBridge = {
    platform: process.platform,
    signIn: () => ipcRenderer.invoke("sign-in"),
    notify: notification => ipcRenderer.send("notify", notification),
    setBadge: count => ipcRenderer.send("badge", count),
    onUpdateReady: listener => {
      const ready = () => listener()
      ipcRenderer.on("update-ready", ready)
      ipcRenderer.send("update-status")
      return () => { ipcRenderer.off("update-ready", ready) }
    },
    installUpdate: () => ipcRenderer.send("install-update"),
    onCommand: listener => {
      const handle = (_event: unknown, command: DesktopCommand) => listener(command)
      ipcRenderer.on("command", handle)
      ipcRenderer.send("commands-ready", true)
      return () => {
        ipcRenderer.off("command", handle)
        ipcRenderer.send("commands-ready", false)
      }
    },
  }
  contextBridge.exposeInMainWorld("moyaiDesktop", bridge)
}
