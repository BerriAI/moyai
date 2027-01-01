import React from "react"
import type { Markdown as Renderer } from "./Markdown"

let renderer: typeof Renderer | undefined
let loading: Promise<void> | undefined

/** Fetches the Markdown renderer. Its parser is about a third of the app's code, and Home draws no Markdown. */
export function loadMarkdown(): Promise<void> {
  return loading ??= import("./Markdown").then(module => { renderer = module.Markdown })
}

function Pending(props: React.ComponentProps<typeof Renderer>) {
  React.use(loadMarkdown())
  const Loaded = renderer!
  return <Loaded {...props} />
}

/** Markdown for components the first screen loads. It draws at once when the renderer has arrived, and nothing until then. */
export function Markdown(props: React.ComponentProps<typeof Renderer>) {
  const Loaded = renderer
  return Loaded ? <Loaded {...props} /> : <React.Suspense fallback={null}><Pending {...props} /></React.Suspense>
}
