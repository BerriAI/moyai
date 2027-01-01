import React from "react"
import { lazyChunk } from "../lazyChunk"
import type { Markdown as MarkdownRenderer } from "./Markdown"

type Props = React.ComponentProps<typeof MarkdownRenderer>
type Page = Parameters<typeof import("./Markdown").warmParserWhenIdle>[0]
let warmIn: Page | undefined
/**
 * Has the parser warm up in this page once the renderer arrives: the browser compiles the parser as it first runs,
 * and samples parsed in idle time keep that out of the first conversation opened. Asked for where the app starts,
 * so a test that loads the renderer starts no timers.
 */
export const warmMarkdownIn = (page: Page) => { warmIn = page }

// The Markdown parser is about a third of the app's code, and Home draws no Markdown.
const Renderer = lazyChunk<Props>(() => import("./Markdown").then(module => {
  if (warmIn) module.warmParserWhenIdle(warmIn)
  return module.Markdown
}))

/** Fetches the Markdown renderer, for a page that draws Markdown as soon as it opens. */
export const loadMarkdown = () => Renderer.load()

/** Markdown for components the first screen loads. It draws at once when the renderer has arrived, and nothing until then. */
export function Markdown(props: Props) {
  return <React.Suspense fallback={null}><Renderer {...props} /></React.Suspense>
}
