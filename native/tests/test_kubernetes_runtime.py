"""Kubernetes probes must reject a responsive but incorrect role or image."""
from contextlib import nullcontext
from types import SimpleNamespace

import pytest
from test_deployment_package import install_environment as install_fixture

from moyai import kubernetes_runtime as runtime

install_environment = install_fixture


@pytest.mark.parametrize('changed', [None, 'X-Moyai-Core', 'X-Moyai-Role', 'X-Moyai-Build', 'X-Moyai-Owner'])
def test_probe_checks_role_release_and_owner(monkeypatch, changed):
    revision = 'a' * 40
    monkeypatch.setenv('MOYAI_PUBLIC_URL', 'https://gateway.example.test/moyai')
    monkeypatch.setenv('MOYAI_BUILD_SHA', revision)
    headers = {'X-Moyai-Core': 'pydantic-v1', 'X-Moyai-Role': 'broker',
               'X-Moyai-Build': revision, 'X-Moyai-Owner': 'active-owner'}
    if changed:
        headers[changed] = '' if changed == 'X-Moyai-Owner' else 'wrong'

    def respond(request, timeout):
        assert request.full_url == 'http://127.0.0.1:8789/health'
        assert request.get_header('Host') == 'gateway.example.test'
        assert timeout == 3
        return nullcontext(SimpleNamespace(status=200, headers=headers))

    monkeypatch.setattr(runtime, 'urlopen', respond)
    assert runtime.healthy('broker') is (changed is None)


def test_probe_failure_closes_readiness_and_marker_removal_is_idempotent(monkeypatch, tmp_path):
    monkeypatch.setenv('MOYAI_PUBLIC_URL', 'https://gateway.example.test/moyai')

    def unavailable(*args, **kwargs):
        raise OSError('connection refused')

    monkeypatch.setattr(runtime, 'urlopen', unavailable)
    assert runtime.healthy('api') is False
    marker = tmp_path / 'ready'
    marker.touch()
    monkeypatch.setattr(runtime, 'MARKER', marker)
    runtime.close_ingress()
    runtime.close_ingress()
    assert not marker.exists()


@pytest.fixture
def replica_state(install_environment, monkeypatch):
    from pathlib import Path

    from moyai.deployment_config import configuration, new_state

    for key, value in install_environment.items():
        monkeypatch.setenv(key, value)
    state = new_state(install_environment, configuration(install_environment, None))
    state.update(phase='initialized', activation_pending=False)
    marker = Path(install_environment['DATA_DIR']) / 'ingress' / 'ready'
    monkeypatch.setattr(runtime, 'MARKER', marker)
    return state


def test_prepare_replica_retries_only_the_same_completed_receipt(tmp_path, replica_state):
    import json

    from moyai.deployment_config import InstallationError, read_private_bytes
    from moyai.kubernetes_fleet import prepare

    source = tmp_path / 'projected'
    def copy(**changes):
        source.write_text(json.dumps({**replica_state, **changes}))
        prepare(source, replica=True)

    copy()
    copy()
    for changes, reason in [({'scope': 'elsewhere'}, 'destination'), ({'activation_pending': True}, 'completed'),
                            ({'revision': 'f' * 40}, 'revision'), ({'other': True}, 'different installation')]:
        with pytest.raises(InstallationError, match=reason):
            copy(**changes)
    assert json.loads(read_private_bytes(tmp_path / 'installation.json')) == replica_state


@pytest.mark.asyncio
@pytest.mark.parametrize("separate_worker", [False, True])
async def test_join_tracks_pause_missing_receipt_and_role_restart(monkeypatch, replica_state, install_environment, separate_worker):
    from unittest.mock import AsyncMock

    import psycopg

    from moyai.deployment_config import write_state

    write_state(install_environment, replica_state)
    connection = AsyncMock()
    connection.__aenter__.return_value = connection
    connection.execute.return_value.fetchone.side_effect = [(False,), (True,), None, (False,), (False,), (False,)]
    monkeypatch.setattr(psycopg.AsyncConnection, 'connect', AsyncMock(return_value=connection))
    observed = []
    monkeypatch.setattr(runtime, 'healthy', lambda role: len(observed) != 4 or role != 'worker')

    class Finished(Exception):
        pass

    async def tick(_delay):
        observed.append(runtime.MARKER.exists())
        if len(observed) == 1:
            runtime.close_ingress()  # A local role restarted between checks.
        if len(observed) == 6:
            raise Finished

    monkeypatch.setattr(runtime.asyncio, 'sleep', tick)
    with pytest.raises(Finished):
        roles = ("api", "broker", "coordinator") if separate_worker else tuple(runtime.PORTS)
        await runtime.join_replica(roles)
    assert observed == [True, False, False, True, separate_worker, True]
