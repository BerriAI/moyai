"""Every error the SDK raises on purpose. Each message says what to do next."""

from __future__ import annotations

from collections.abc import Iterable
from difflib import get_close_matches

MAX_LISTED = 12


class MoyaiSDKError(Exception):
    """Base class for every error moyai_sdk raises on purpose."""


class UserError(MoyaiSDKError):
    """The SDK was called with options it cannot act on."""


class UnknownNameError(UserError, LookupError):
    """A setup, harness, model, pool or failure class name the SDK does not know."""


class NoSetupsError(UserError):
    """Nothing is left to pick from."""


class CLINotFoundError(MoyaiSDKError):
    """No harness can run: every one is missing its binary or its API key."""


class ProcessError(MoyaiSDKError):
    """A harness process ended without a usable result."""

    def __init__(self, message: str, exit_code: int | None = None, stderr: str | None = None) -> None:
        super().__init__(message)
        self.exit_code = exit_code
        self.stderr = stderr


class VerifyError(MoyaiSDKError):
    """The verify step itself broke, so the run has no trustworthy outcome."""


def did_you_mean(name: str, known: Iterable[str]) -> str:
    by_folded = {option.casefold(): option for option in known}
    close = get_close_matches(name.casefold(), list(by_folded), n=1, cutoff=0.5)
    return f" Did you mean {by_folded[close[0]]!r}?" if close else ""


def unknown_name(kind: str, name: str, known: Iterable[str]) -> UnknownNameError:
    options = sorted(known)
    listed = ", ".join(repr(option) for option in options[:MAX_LISTED]) if options else "none yet"
    if len(options) > MAX_LISTED:
        listed += f" and {len(options) - MAX_LISTED} more"
    return UnknownNameError(f"Unknown {kind} {name!r}.{did_you_mean(name, options)} Known: {listed}.")
