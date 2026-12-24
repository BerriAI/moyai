import React from "react"
import { isChunkLoadError } from "../chunkReload"

export function ErrorFallback({ error, onReload }: { error: unknown; onReload: () => void }) {
  const message = error instanceof Error ? error.message : String(error ?? "Unknown error")
  return (
    // Inline styles: the stylesheet chunk may be exactly what failed to load.
    <div
      role="alert"
      style={{
        minHeight: "100vh",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "0.75rem",
        padding: "2rem",
        background: "#101014",
        color: "#e8e8ea",
        fontFamily: "system-ui, sans-serif",
        textAlign: "center",
      }}
    >
      <h1 style={{ fontSize: "1.25rem", margin: 0 }}>Something went wrong</h1>
      <p style={{ margin: 0, maxWidth: "36rem", opacity: 0.8 }}>
        The app hit an unexpected error. Reloading usually fixes this.
      </p>
      <code style={{ maxWidth: "36rem", overflowWrap: "anywhere", opacity: 0.6, fontSize: "0.8rem" }}>
        {message}
      </code>
      <button
        type="button"
        onClick={onReload}
        style={{
          marginTop: "0.5rem",
          padding: "0.5rem 1.25rem",
          borderRadius: "0.5rem",
          border: "1px solid #3a3a42",
          background: "#1c1c22",
          color: "inherit",
          font: "inherit",
          cursor: "pointer",
        }}
      >
        Reload
      </button>
    </div>
  )
}

type ErrorBoundaryProps = { children: React.ReactNode; onError?: (error: unknown) => boolean | void }
type ErrorBoundaryState = { failed: boolean; error: unknown; reloading?: boolean }

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { failed: false, error: undefined }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { failed: true, error }
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo) {
    if (this.props.onError?.(error)) {
      this.setState({ reloading: true })
      return
    }
    if (this.props.onError && isChunkLoadError(error)) this.setState({ reloading: false })
    console.error("Unhandled render error", error, info.componentStack)
  }

  render() {
    if (this.state.failed) {
      if (this.state.reloading ?? (this.props.onError && isChunkLoadError(this.state.error))) {
        return <p role="status">Reloading Moyai…</p>
      }
      return <ErrorFallback error={this.state.error} onReload={() => window.location.reload()} />
    }
    return this.props.children
  }
}
