import type { PendingToolCall } from "../generated/api"

type CalendarChange = NonNullable<PendingToolCall["calendar_change"]>

export function calendarApprovalTitle(change: CalendarChange | null) {
  if (!change) return undefined
  if ("meeting" in change) return "Create this Calendar meeting?"
  const action = "changes" in change ? "Edit" : "Cancel"
  const target = { event: "meeting", instance: "occurrence", series: "entire recurring series" }[change.target]
  return `${action} this ${target}?`
}

export function CalendarApprovalDetails({ change }: { change: CalendarChange }) {
  const details = "meeting" in change ? change.meeting : "changes" in change ? change.changes : null
  const notification = { all: "All guests", externalOnly: "Guests using other calendar services", none: "No update emails requested" }[change.send_updates]
  return <div className="automation-approval"><dl>
    <dt>Calendar</dt><dd>{change.calendar_id}</dd>
    {"current_title" in change && <><dt>Current meeting</dt><dd>{change.current_title || "Untitled meeting"}</dd>
      <dt>Current start</dt><dd>{change.current_start}</dd></>}
    {details?.summary && <><dt>Title</dt><dd>{details.summary}</dd></>}
    {details?.period && <><dt>Start</dt><dd>{details.period.start}</dd><dt>End</dt><dd>{details.period.end}</dd>
      {details.period.time_zone && <><dt>Time zone</dt><dd>{details.period.time_zone}</dd></>}</>}
    {details?.location != null && <><dt>Location</dt><dd>{details.location || "Clear location"}</dd></>}
    {details?.description != null && <><dt>Description</dt><dd>{details.description || "Clear description"}</dd></>}
    {"meeting" in change && !!change.meeting.recurrence?.length && <><dt>Recurrence</dt><dd>{change.meeting.recurrence.join(" · ")}</dd></>}
    {"current_attendees" in change && <><dt>Current attendees</dt><dd>{change.current_attendees.join(", ") || "None"}</dd></>}
    {(details?.attendees != null || "meeting" in change) && <><dt>Proposed attendees</dt><dd>{details?.attendees?.join(", ") || "None"}</dd></>}
    <dt>Google update emails</dt><dd>{notification}</dd>
    <dt>Event ID</dt><dd>{change.event_id}</dd>
    {"etag" in change && <><dt>Reviewed revision</dt><dd>{change.etag}</dd></>}
  </dl></div>
}
