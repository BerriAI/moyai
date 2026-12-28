import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core"

// Share the WebAssembly module only. evalCode creates a fresh runtime per
// invocation. The console and user code both run inside that guest.
const engine = await newQuickJSWASMModuleFromVariant(variant)

export function runJavaScript(code: string): string {
  const result = engine.evalCode(
    `
    (() => {
      let output = ""
      globalThis.console = { log(...args) {
        output += args.join(" ") + "\\n"
        if (output.length > 32000) throw new Error("Output limit exceeded")
      } }
      ;(0, eval)(${JSON.stringify(code)})
      return output
    })()
  `,
    {
      memoryLimitBytes: 16 * 1024 * 1024,
      maxStackSizeBytes: 512 * 1024,
      shouldInterrupt: shouldInterruptAfterDeadline(Date.now() + 1000),
    },
  )
  if (typeof result !== "string") throw new Error("Invalid script output")
  return result
}
