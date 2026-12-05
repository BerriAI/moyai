"""Signed synthetic hooks exercise SDK verification and durable app isolation."""

import hashlib
import hmac
import json
import time

from test_bot_slack_installations import slack_sdk

__all__ = ["slack_sdk"]


def signed(body, *, secret="synthetic-signing-secret", timestamp=None):
    raw = json.dumps(body).encode()
    stamp = str(int(time.time()) if timestamp is None else timestamp)
    signature = hmac.new(secret.encode(), b"v0:" + stamp.encode() + b":" + raw, hashlib.sha256).hexdigest()
    return raw, {"x-slack-request-timestamp": stamp, "x-slack-signature": "v0=" + signature}


def event(**changes):
    return {
        "type": "event_callback", "api_app_id": "ATEST001", "team_id": "TLOCAL01", "event_id": "EvTEST01",
        "event": {"type": "app_mention", "user": "UOWNER01", "channel": "CPUBLIC1",
                  "ts": "1795900000.000001", "text": "<@UBOT001> Help with this release."},
        **changes,
    }
