import type { PendingToolCall } from "../generated/api"

type CalendarChange = NonNullable<PendingToolCall["calendar_change"]>

export function calendarApprovalTitle(change: CalendarChange | null) {
  return change ? "Create this Calendar meeting?" : undefined
}

export function CalendarApprovalDetails({ change }: { change: CalendarChange }) {
  const details = change.meeting
  const notification = { all: "All guests", externalOnly: "Guests using other calendar services", none: "No update emails requested" }[change.send_updates]
  return <div className="automation-approval"><dl>
    <dt>Calendar</dt><dd>{change.calendar_id}</dd>
    {details.summary && <><dt>Title</dt><dd>{details.summary}</dd></>}
    {details.period && <><dt>Start</dt><dd>{details.period.start}</dd><dt>End</dt><dd>{details.period.end}</dd>
      {details.period.time_zone && <><dt>Time zone</dt><dd>{details.period.time_zone}</dd></>}</>}
    {details.location != null && <><dt>Location</dt><dd>{details.location || "Clear location"}</dd></>}
    {details.description != null && <><dt>Description</dt><dd>{details.description || "Clear description"}</dd></>}
    {!!details.recurrence?.length && <><dt>Recurrence</dt><dd>{details.recurrence.join(" · ")}</dd></>}
    <dt>Attendees</dt><dd>{details.attendees?.join(", ") || "None"}</dd>
    <dt>Google update emails</dt><dd>{notification}</dd>
    <dt>Event ID</dt><dd>{change.event_id}</dd>
  </dl></div>
}
