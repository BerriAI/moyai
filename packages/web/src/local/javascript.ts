import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core"

// Share the WebAssembly module only. Each invocation gets a fresh runtime.
// The console and user code both run inside that guest.
const engine = await newQuickJSWASMModuleFromVariant(variant)

export function runJavaScript(code: string): string {
  const expired = shouldInterruptAfterDeadline(Date.now() + 1000)
  let interrupted = false
  const runtime = engine.newRuntime({
    memoryLimitBytes: 16 * 1024 * 1024,
    maxStackSizeBytes: 512 * 1024,
    interruptHandler: (runtime) => (interrupted ||= !!expired(runtime)),
  })
  const context = runtime.newContext()
  const unwrap = <T>(result: { error?: { dispose(): void }; value?: T }): T => {
    if (!result.error) return result.value as T
    const error = context.dump(result.error as never)
    result.error.dispose()
    throw error
  }
  try {
    const read = unwrap(
      context.evalCode(`
    (() => {
      let output = ""
      globalThis.console = { log(...args) {
        output += args.join(" ") + "\\n"
        if (output.length > 32000) throw new Error("Output limit exceeded")
      } }
      ;(0, eval)(${JSON.stringify(code)})
      return () => output
    })()
  `),
    )
    try {
      // Promise callbacks and async continuations only run when asked to.
      unwrap(runtime.executePendingJobs())
      // An interrupted async function only rejects its own promise.
      if (interrupted) throw new Error("interrupted")
      const output = unwrap(context.callFunction(read, context.undefined))
      const result = context.dump(output)
      output.dispose()
      if (typeof result !== "string") throw new Error("Invalid script output")
      return result
    } finally {
      read.dispose()
    }
  } finally {
    context.dispose()
    runtime.dispose()
  }
}
