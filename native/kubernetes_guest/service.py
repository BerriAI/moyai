"""TLS/authentication and idle expiry for the shared workspace guest.

The common command/checkpoint implementation remains the same as Lambda's.
This process runs only inside the untrusted computer, never on the Moyai host.
"""
import ctypes
import hmac
import os
import ssl
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, "/opt/moyai-lambda")
import service as guest

TRANSPORT = Path("/run/moyai-transport")
LAST_ACTIVITY = time.monotonic()
IDLE_SECONDS = int(os.environ.get("MOYAI_GUEST_IDLE_TIMEOUT", "600"))


class Handler(guest.Handler):
    def do_GET(self):
        if self.path != "/health":
            return self.reply(404, {"error": "Not found"})
        return self.reply(200, {"version": 1, "bootstrapped": guest.BOOTSTRAPPED})

    def do_POST(self):
        global LAST_ACTIVITY
        if not hmac.compare_digest(
            self.headers.get("X-Moyai-Sandbox-Token", ""), (TRANSPORT / "token").read_text(),
        ):
            return self.reply(401, {"error": "Unauthorized"})
        if self.path not in {
            "/health", "/initialize", "/job", "/checkpoint", "/upload", "/checkpoint/finish",
            "/command", "/command/read", "/command/stop",
        }:
            return self.reply(404, {"error": "Not found"})
        with guest.LOCK:
            LAST_ACTIVITY = time.monotonic()
        return super().do_POST()


def expire_idle():
    while True:
        time.sleep(1)
        with guest.LOCK:
            if (
                time.monotonic() - LAST_ACTIVITY >= IDLE_SECONDS and guest.BUSY is None
                and not any(process.poll() is None for process in guest.PROCESSES.values())
            ):
                # The admitted-turn keepalive sends authenticated health probes.
                # Kubelet readiness probes do not extend the idle clock.
                os._exit(0)


if __name__ == "__main__":
    if (TRANSPORT / "pod-uid").read_text() != os.environ.get("MOYAI_GUEST_POD_UID"):
        raise RuntimeError("Transport credentials belong to another Pod; restore the accepted checkpoint.")
    if not 1 <= IDLE_SECONDS <= 86400:
        raise ValueError("Invalid guest idle timeout")
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0):
        raise OSError(ctypes.get_errno(), "Could not own guest processes")
    if not guest.checkpoint.BASELINE.exists():
        guest.checkpoint.baseline()
    guest.ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    guest.BOOTSTRAPPED = True
    LAST_ACTIVITY = time.monotonic()
    server = ThreadingHTTPServer(("0.0.0.0", 8443), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(TRANSPORT / "tls.crt", TRANSPORT / "tls.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=expire_idle, daemon=True).start()
    server.serve_forever()
