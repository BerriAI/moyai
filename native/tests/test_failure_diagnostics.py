
from temporalio.exceptions import ActivityError, ApplicationError

from moyai.failure_diagnostics import capture_failure


def test_failure_capture_preserves_exception_and_activity_types_without_messages():
    cause = ApplicationError("private-provider-payload", type="PendingEffectError")
    error = ActivityError(
        "private-transport-message", scheduled_event_id=1, started_event_id=2,
        identity="private-worker-identity", activity_type="moyai_effects_reserve",
        activity_id="16", retry_state=None,
    )
    error.__cause__ = cause
    assert capture_failure(error) == {"exception_chain": [
        {"type": "ActivityError", "activity_type": "moyai_effects_reserve", "activity_id": "16"},
        {"type": "ApplicationError", "application_type": "PendingEffectError"},
    ]}
    cause.__cause__ = error
    assert len(capture_failure(error)["exception_chain"]) == 2
