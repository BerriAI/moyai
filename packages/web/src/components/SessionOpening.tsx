import React from "react"

// Shown while a selected session's transcript is still loading. The sketch
// mirrors the conversation layout — title, transcript rows, composer — so the
// workspace keeps its shape without previewing content or offering controls.
export function SessionOpening() {
  return (
    <div className="conversation session-opening" role="status">
      <span className="sr-only">Opening session…</span>
      <header className="topbar" aria-hidden="true">
        <span className="skeleton-row" data-shape="title" />
      </header>
      <div className="workspace" aria-hidden="true">
        <div className="chat">
          <div className="transcript-wrap">
            <div className="transcript">
              <div className="transcript-body">
                <span className="skeleton-row" data-shape="user" />
                <div className="skeleton-paragraph">
                  <span className="skeleton-row" />
                  <span className="skeleton-row" />
                  <span className="skeleton-row" />
                </div>
                <span className="skeleton-row" data-shape="activity" />
                <div className="skeleton-paragraph">
                  <span className="skeleton-row" />
                  <span className="skeleton-row" />
                </div>
              </div>
            </div>
          </div>
          <div className="composer-wrap">
            <div className="skeleton-composer" />
          </div>
        </div>
      </div>
    </div>
  )
}
