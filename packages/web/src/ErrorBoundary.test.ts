import assert from "node:assert/strict"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ErrorBoundary, ErrorFallback } from "./components/ErrorBoundary"

function findByType(node: unknown, type: string, found: React.ReactElement[] = []): React.ReactElement[] {
  if (React.isValidElement(node)) {
    if (node.type === type) found.push(node)
    const { children } = node.props as { children?: React.ReactNode }
    React.Children.forEach(children, child => { findByType(child, type, found) })
  }
  return found
}

test("renders its children until a render error happens", () => {
  const markup = renderToStaticMarkup(
    React.createElement(ErrorBoundary, null, React.createElement("span", null, "session view")),
  )
  assert.match(markup, /session view/)
  assert.doesNotMatch(markup, /Something went wrong/)
})

test("derives failed state from a thrown render error", () => {
  const error = new Error("boom")
  assert.deepEqual(ErrorBoundary.getDerivedStateFromError(error), { failed: true, error })
  // Thrown non-Error values (even undefined) must still flip the boundary.
  assert.deepEqual(ErrorBoundary.getDerivedStateFromError(undefined), { failed: true, error: undefined })
})

test("shows the fallback with a Reload button once a render error is caught", () => {
  const boundary = new ErrorBoundary({ children: React.createElement("span", null, "session view") })
  boundary.state = ErrorBoundary.getDerivedStateFromError(new Error("Importing a module script failed."))
  const markup = renderToStaticMarkup(boundary.render() as React.ReactElement)
  assert.match(markup, /Something went wrong/)
  assert.match(markup, /Importing a module script failed/)
  assert.match(markup, /<button[^>]*>Reload<\/button>/)
  assert.doesNotMatch(markup, /session view/)
})

test("componentDidCatch reports the error to onError", () => {
  const seen: unknown[] = []
  const boundary = new ErrorBoundary({ children: null, onError: error => { seen.push(error) } })
  const error = new Error("Failed to fetch dynamically imported module: https://x/assets/chunk.js")
  const originalConsoleError = console.error
  console.error = () => {}
  try {
    boundary.componentDidCatch(error, { componentStack: "at App" } as React.ErrorInfo)
  } finally {
    console.error = originalConsoleError
  }
  assert.deepEqual(seen, [error])
})

test("does not show the generic error while a chunk reload is in progress", t => {
  const error = new Error("Failed to fetch dynamically imported module: https://x/assets/chunk.js")
  const boundary = new ErrorBoundary({ children: null, onError: () => true })
  boundary.state = ErrorBoundary.getDerivedStateFromError(error)
  t.mock.method(console, "error", () => {})
  t.mock.method(boundary, "setState", (update: Partial<ErrorBoundary["state"]>) => { Object.assign(boundary.state, update) })
  const initialMarkup = renderToStaticMarkup(boundary.render() as React.ReactElement)
  assert.match(initialMarkup, /Reloading Moyai/)
  assert.doesNotMatch(initialMarkup, /Something went wrong/)
  boundary.componentDidCatch(error, { componentStack: "at App" } as React.ErrorInfo)
  const markup = renderToStaticMarkup(boundary.render() as React.ReactElement)
  assert.match(markup, /Reloading Moyai/)
  assert.doesNotMatch(markup, /Something went wrong/)
})

test("shows the manual fallback if chunk recovery declines to reload", t => {
  const error = new Error("Failed to fetch dynamically imported module: https://x/assets/chunk.js")
  const boundary = new ErrorBoundary({ children: null, onError: () => false })
  boundary.state = ErrorBoundary.getDerivedStateFromError(error)
  t.mock.method(console, "error", () => {})
  t.mock.method(boundary, "setState", (update: Partial<ErrorBoundary["state"]>) => { Object.assign(boundary.state, update) })
  boundary.componentDidCatch(error, { componentStack: "at App" } as React.ErrorInfo)
  const markup = renderToStaticMarkup(boundary.render() as React.ReactElement)
  assert.match(markup, /Something went wrong/)
  assert.match(markup, /<button[^>]*>Reload<\/button>/)
})

test("the Reload button triggers the provided reload handler", () => {
  let reloads = 0
  const fallback = ErrorFallback({ error: "stale chunk", onReload: () => { reloads++ } })
  const [button] = findByType(fallback, "button")
  assert.ok(button, "fallback must contain a button")
  ;(button.props as { onClick: () => void }).onClick()
  assert.equal(reloads, 1)
})
