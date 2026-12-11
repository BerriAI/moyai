"""Public preparation notices; never expose arbitrary provider exception text."""

from temporalio.exceptions import ApplicationError

PREPARATION_BLOCKED_TYPE = "ProductPreparationBlocked"
MESSAGES = {
    "github_instructions_ambiguous": "Choose one GitHub repository connection for this task and retry.",
    "github_instructions_unavailable": (
        "Moyai could not load the root AGENTS.md before starting this task. Check that the file exists on "
        "the selected repository’s default branch and the selected GitHub MCP connection permits the file read."
    ),
    "guest_configuration_missing": (
        "This chat requires a protected Lambda agent. Configure the guest broker and its authenticated "
        "Temporal service before retrying. No central agent ran."
    ),
    "guest_profile_unavailable": (
        "This Lambda installation does not support the full chat agent yet. "
        "Your message is saved; no central agent ran."
    ),
    "guest_input_unsupported": (
        "The Lambda guest cannot resume this input with its current protocol. Its saved history is preserved."
    ),
    "workspace_checkpoint_missing": (
        "This conversation's computer expired without a current, verified checkpoint. "
        "Saved messages, approvals and downloads are retained. No action was replayed "
        "and no empty replacement computer was started."
    ),
    "workspace_uncertain_effect": (
        "An earlier action still has an uncertain outcome. Resolve its existing receipt "
        "before restoring this computer; recovery will not repeat the action."
    ),
    "workspace_in_use": (
        "The computer is still controlled by a person or has an unsettled desktop action. "
        "Release control and let the action settle before restoring it."
    ),
    "workspace_checkpoint_invalid": (
        "Workspace recovery stopped because the saved checkpoint no longer matches this task. "
        "Saved messages and downloads are retained. No action was replayed or empty computer started."
    ),
    "workspace_authority_changed": (
        "Workspace recovery stopped because this task's permissions or ownership changed. "
        "No replacement was authorized and no action was replayed."
    ),
    "workspace_maintenance_recovery_required": (
        "A filesystem image and task checkpoint were preserved before this task stopped. "
        "They are retained, but resuming the stopped task requires a reviewed recovery. "
        "No old action was replayed and no empty computer was started."
    ),
    "workspace_maintenance_capture_unverified": (
        "This stopped task retains a maintenance capture record, but it has not been published "
        "as a verified filesystem checkpoint. Reviewed recovery is required; no capture or old action was repeated."
    ),
    "recovery_collection_incomplete": (
        "The earlier recovery collector could not read every visible file. "
        "The old computer has not been drained. Review its original recovery package "
        "and move the missing files before retrying continuation."
    ),
}


def preparation_blocked(code: str) -> ApplicationError:
    return ApplicationError(MESSAGES[code], code, type=PREPARATION_BLOCKED_TYPE, non_retryable=True)


def public_preparation_message(error: BaseException) -> str | None:
    """Unwrap Temporal's activity failure without trusting its message/details."""
    seen: set[int] = set()
    current: BaseException | None = error
    for _ in range(8):
        if current is None or id(current) in seen:
            break
        seen.add(id(current))
        if isinstance(current, ApplicationError) and current.type == PREPARATION_BLOCKED_TYPE:
            if len(current.details) == 1 and isinstance(current.details[0], str):
                return MESSAGES.get(current.details[0])
            return None
        cause = getattr(current, "cause", None) or current.__cause__
        current = cause if isinstance(cause, BaseException) else None
    return None
