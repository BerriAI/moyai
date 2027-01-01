import React from "react"
import type { Markdown as Renderer } from "./Markdown"

let renderer: typeof Renderer | undefined
let loading: Promise<void> | undefined

/** Fetches the Markdown renderer. Its parser is about a third of the app's code, and Home draws no Markdown. */
export function loadMarkdown(): Promise<void> {
  return loading ??= import("./Markdown").then(module => { renderer = module.Markdown })
}

function Loaded(props: React.ComponentProps<typeof Renderer>) {
  if (!renderer) React.use(loadMarkdown())
  const Markdown = renderer!
  return <Markdown {...props} />
}

/** Markdown for components the first screen loads. It draws at once when the renderer has arrived, and nothing until then. */
export function Markdown(props: React.ComponentProps<typeof Renderer>) {
  return <React.Suspense fallback={null}><Loaded {...props} /></React.Suspense>
}
