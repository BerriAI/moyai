import React from "react"
import { CopyValue, PanelHeader } from "./ManagementUI"
import { timing } from "../timing"
import { deviceNow, timingReport } from "../timingReport"

/** What this browser timed since the page loaded, to read here or copy to whoever is looking into a slow app. */
export function SpeedReport() {
  // Read once when the section opens: reading it is itself timed, and text that changed under the reader could not
  // be copied whole. Read after the page behind has been put away, so a conversation left half drawn is in it.
  const [report, setReport] = React.useState("")
  React.useLayoutEffect(() => setReport(timingReport(timing.snapshot(), deviceNow())), [])
  return <section className="settings-section">
    <PanelHeader as="h2" title="Speed on this device"
      description="How long this browser took to load Moyai, open sessions, open the menu and send, since this page loaded. It stays on this device and holds no messages, titles or names." />
    <CopyValue label="Speed report" value={report} multiline />
  </section>
}
