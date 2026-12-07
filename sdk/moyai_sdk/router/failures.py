"""Why a run failed, and whether that failure counts against the setup that ran it."""

from __future__ import annotations

from enum import Enum

from ..errors import UserError, unknown_name


class FailureClass(Enum):
    # the setup's own doing: counted as a failed trial
    AGENT_ERROR = "agent_error"
    AGENT_TIMEOUT = "agent_timeout"
    REFUSAL = "refusal"
    VERIFIER_FAILED = "verifier_failed"  # the verifier ran to the end and said no, e.g. reward 0
    # not the setup's doing: logged, never counted as a trial
    INFRA = "infra"
    PROVIDER_ERROR = "provider_error"
    RATE_LIMIT = "rate_limit"
    NETWORK = "network"
    AUTH = "auth"
    INFRA_TIMEOUT = "infra_timeout"
    ENVIRONMENT = "environment"
    IMAGE_BUILD = "image_build"
    VERIFIER_CRASHED = "verifier_crashed"  # the verifier itself broke, so there is no verdict
    CANCELLED = "cancelled"

    @property
    def is_infra(self) -> bool:
        return self not in _SETUP_FAILURES

    @classmethod
    def parse(cls, text: str) -> FailureClass:
        """Turn a string from a CLI flag, a config file or a log line into a FailureClass."""
        name = text.strip().lower()
        if name == RETIRED_VERIFIER_ERROR:
            raise UserError(
                f"{RETIRED_VERIFIER_ERROR!r} was split in two because it hid real failures. Use 'verifier_failed' "
                "when the verifier finished and rejected the work (counted as a failed trial), or 'verifier_crashed' "
                "when the verifier itself broke (infra, not counted)."
            )
        try:
            return cls(name)
        except ValueError:
            raise unknown_name("failure class", text, (member.value for member in cls)) from None


RETIRED_VERIFIER_ERROR = "verifier_error"
_SETUP_FAILURES = frozenset(
    {FailureClass.AGENT_ERROR, FailureClass.AGENT_TIMEOUT, FailureClass.REFUSAL, FailureClass.VERIFIER_FAILED}
)

HARBOR_EXCEPTIONS: dict[str, FailureClass] = {
    "UnknownApiError": FailureClass.PROVIDER_ERROR,
    "NetworkConnectionError": FailureClass.NETWORK,
    "AgentAuthenticationError": FailureClass.AUTH,
    "AlreadyExistsError": FailureClass.ENVIRONMENT,
    "RemoteOperationError": FailureClass.ENVIRONMENT,
    "ConnectionRefusedError": FailureClass.NETWORK,
    "AgentSetupTimeoutError": FailureClass.ENVIRONMENT,
    "RewardFileNotFoundError": FailureClass.VERIFIER_CRASHED,
    "VerifierTimeoutError": FailureClass.VERIFIER_CRASHED,
    "RegradeError": FailureClass.VERIFIER_CRASHED,
    "AgentTimeoutError": FailureClass.AGENT_TIMEOUT,
    "OutputTokenExceededError": FailureClass.AGENT_ERROR,
    "ContextWindowExceededError": FailureClass.AGENT_ERROR,
    "NonZeroAgentExitCodeError": FailureClass.AGENT_ERROR,
    "AgentSafetyRefusalError": FailureClass.REFUSAL,
}


def classify_exception(name: str | None) -> FailureClass | None:
    """Map a Harbor / Terminal-Bench exception name to a FailureClass. Unknown names count as agent errors."""
    if not name:
        return None
    return HARBOR_EXCEPTIONS.get(name.split(":")[0].strip(), FailureClass.AGENT_ERROR)
