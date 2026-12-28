import { Bash, defineCommand } from "just-bash/browser"

const js = defineCommand("js", async (args, ctx) => {
  try {
    const code = args[0] === "-e" ? args[1] : args[0] && (await ctx.fs.readFile(ctx.fs.resolvePath(ctx.cwd, args[0])))
    if (code == null) throw new Error("Usage: js file.js or js -e 'code'")
    const { runJavaScript } = await import("./javascript.js")
    return { stdout: runJavaScript(code), stderr: "", exitCode: 0 }
  } catch (error) {
    return { stdout: "", stderr: `js: ${(error as Error).message}\n`, exitCode: 1 }
  }
})

// Keep the entire filesystem in this worker. No host mount or network adapter.
const bash = new Bash({
  cwd: "/workspace",
  customCommands: [js],
  executionLimitProfile: "hardened",
  executionLimits: { maxExecutionTimeMs: 5000, maxFileSystemBytes: 8 * 1024 * 1024, maxOutputSize: 32000 },
})
await bash.fs.mkdir("/workspace", { recursive: true })

let active: AbortController | undefined
self.onmessage = async ({ data }) => {
  if (data.cancel) {
    active?.abort()
    return
  }
  active = new AbortController()
  try {
    if (data.download) {
      self.postMessage({ bytes: await bash.fs.readFileBuffer(data.download) })
      return
    }
    if (data.file) {
      const file: File = data.file
      if (file.name.includes("/") || file.size > 4 * 1024 * 1024) throw new Error("Choose a file up to 4 MB.")
      const bytes = new Uint8Array(await file.arrayBuffer())
      active.signal.throwIfAborted()
      await bash.fs.writeFile(`/workspace/${file.name}`, bytes)
    }
    const result = data.command ? await bash.exec(data.command, { signal: active.signal }) : undefined
    const files = []
    for (const path of bash.fs.getAllPaths()) {
      if (path.startsWith("/workspace/") && (await bash.fs.lstat(path)).isFile) files.push(path)
    }
    self.postMessage({ files, output: result && result.stdout + result.stderr, exitCode: result?.exitCode })
  } catch (error) {
    self.postMessage({ error: (error as Error).message })
  } finally {
    active = undefined
  }
}
