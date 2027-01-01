import React from "react"
import { preloadChunkWhenIdle } from "./chunkReload"

/**
 * A component whose code is its own chunk and can be fetched before it is shown.
 * React.lazy alone always shows the fallback on its first render, even when the chunk has arrived, and React then
 * holds the content back for about 300 ms so the fallback does not flicker. A chunk that is already here draws at once.
 */
export function lazyChunk<Props extends object>(load: () => Promise<React.ComponentType<Props>>) {
  let loaded: React.ComponentType<Props> | undefined
  let fetching: Promise<{ default: React.ComponentType<Props> }> | undefined
  let failure: { error: unknown } | undefined
  // One fetch per page, shared by the early fetch and the tap. A second import would not wait for the stylesheet
  // the first one asked for, and after a failure it could draw the page unstyled. Safari never fetches a failed
  // module again either. So a failure stays: asking for the chunk later throws it, and the page reloads once.
  const fetch = () => fetching ??= load().then(component => {
    loaded = component
    return { default: component }
  }, error => {
    failure = { error }
    throw error
  })
  const Lazy = React.lazy(fetch)
  function Chunk(props: Props) {
    // Chosen once per mount: changing the component type later would remount it and drop its state.
    const [Component] = React.useState<React.ComponentType<Props>>(() => loaded ?? Lazy)
    return <Component {...props} />
  }
  return Object.assign(Chunk, {
    load: fetch,
    /**
     * For a render that should not draw at all before the chunk is here. Suspends it until the chunk arrives.
     * A failed fetch is thrown as its error: suspending on it again would show the fallback forever.
     */
    suspend: () => {
      if (loaded) return
      if (failure) throw failure.error
      throw fetch()
    },
    /** Fetches the chunk once the page is idle. Returns a cancel for an effect cleanup. */
    preloadWhenIdle: () => fetching ? () => {} : preloadChunkWhenIdle(fetch),
  })
}
