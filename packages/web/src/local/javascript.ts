import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { newQuickJSWASMModuleFromVariant, Scope, shouldInterruptAfterDeadline } from "quickjs-emscripten-core"

// Share the WebAssembly module only. Each invocation gets a fresh runtime.
// The console and user code both run inside that guest.
const engine = await newQuickJSWASMModuleFromVariant(variant)

export function runJavaScript(code: string): string {
  return Scope.withScope((scope) => {
    const expired = shouldInterruptAfterDeadline(Date.now() + 1000)
    let interrupted = false
    const runtime = scope.manage(
      engine.newRuntime({
        memoryLimitBytes: 16 * 1024 * 1024,
        maxStackSizeBytes: 512 * 1024,
        interruptHandler: (runtime) => (interrupted ||= !!expired(runtime)),
      }),
    )
    const context = scope.manage(runtime.newContext())
    const unwrap = <T>(result: { error?: { dispose(): void }; value?: T }): T => {
      if (!result.error) return result.value as T
      const error = context.dump(result.error as never)
      result.error.dispose()
      throw error
    }
    const script = scope.manage(
      unwrap(
        context.evalCode(`
    (() => {
      let output = ""
      globalThis.console = { log(...args) {
        output += args.join(" ") + "\\n"
        if (output.length > 32000) throw new Error("Output limit exceeded")
      } }
      const value = (0, eval)(${JSON.stringify(code)})
      return { value, read: () => output }
    })()
  `),
      ),
    )
    // Promise callbacks and async continuations only run when asked to.
    unwrap(runtime.executePendingJobs())
    // An interrupted async function only rejects its own promise.
    if (interrupted) throw new Error("interrupted")
    // Fail like a synchronous throw when the script ends in a rejected promise.
    const state = context.getPromiseState(scope.manage(context.getProp(script, "value")))
    if (state.type === "rejected") unwrap(state)
    if (state.type === "fulfilled" && !state.notAPromise) state.value.dispose()
    const read = scope.manage(context.getProp(script, "read"))
    const result = context.dump(scope.manage(unwrap(context.callFunction(read, context.undefined))))
    if (typeof result !== "string") throw new Error("Invalid script output")
    return result
  })
}
