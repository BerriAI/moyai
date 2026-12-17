import asyncio
import os
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from gateway import run_platform_reconcile as recovery
from hermes_cli import gateway_runtime_start as runtime


async def check_acp():
    pending = asyncio.get_running_loop().create_future()
    with (
        patch.dict(os.environ, {"COMMIT_HERMES_ACP": "1"}),
        patch.object(recovery, "_recover_beside_start", return_value=pending),
        patch.object(recovery.asyncio, "wait", wraps=asyncio.wait) as wait,
    ):
        installed, rest = await asyncio.wait_for(recovery.recover_plugins_for_start(), timeout=2)
        wait.assert_awaited_once_with({pending}, timeout=0.25)
    assert not installed and rest is pending and not pending.done()
    runner = Mock()
    recovery.start_recovered_platforms(runner, rest)
    pending.set_result(True)
    await asyncio.sleep(0)
    runner._schedule_platform_reconcile.assert_called_once_with(None, "plugin-installed")
    print("ACP gateway started with recovery pending and reconciled the late platform")


async def check_direct_gateway():
    pending = asyncio.get_running_loop().create_future()
    with (
        patch.dict(os.environ),
        patch.object(recovery, "_recover_beside_start", return_value=pending),
        patch.object(recovery.asyncio, "wait", wraps=asyncio.wait) as wait,
    ):
        os.environ.pop("COMMIT_HERMES_ACP", None)
        startup = asyncio.create_task(recovery.recover_plugins_for_start())
        await asyncio.sleep(0)
        wait.assert_awaited_once_with({pending}, timeout=5.0)
        assert not startup.done()
        pending.set_result(True)
        assert await startup == (True, None)
    print("Direct gateway startup retained the five-second recovery wait")


async def main():
    await check_acp()
    await check_direct_gateway()


asyncio.run(main())


def check_gateway_process_group():
    if sys.platform != "linux":
        return
    for acp in (True, False):
        with (
            TemporaryDirectory() as home,
            patch.dict(os.environ),
            patch.object(runtime.subprocess, "Popen") as spawn,
            patch.object(runtime, "reap_in_background"),
        ):
            os.environ.pop("COMMIT_HERMES_ACP", None)
            if acp:
                os.environ["COMMIT_HERMES_ACP"] = "1"
            runtime.spawn_unmanaged_gateway(Path(home), deadline=time.monotonic() + 5, idle_exit=True)
            assert spawn.call_args.kwargs.get("start_new_session", False) is not acp, (
                "ACP gateways must stay in the runner-owned process group; other gateways must detach"
            )
    print("ACP gateway stays in the runner-owned process group; direct gateway still detaches")


check_gateway_process_group()
