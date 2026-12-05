"""Opt-in pinned-image loader check; this is not SQL authentication or app E2E."""
import json
import os
import subprocess
from urllib.parse import quote, quote_plus

import pytest
import yaml

from test_chart import CHART


@pytest.mark.skipif(os.environ.get("MOYAI_TEST_TEMPORAL_CONFIG") != "1",
                    reason="requires the pinned Temporal image locally; opt in with MOYAI_TEST_TEMPORAL_CONFIG=1")
@pytest.mark.parametrize("password", [
    "synthetic", 'synthetic "quote" \\slash\nnewline-é +%', ' \tleading "quote" \\slash\n+%#é\n ',
], ids=["plain-password", "special-password", "boundary-whitespace-password"])
def test_actual_server_loader_parses_the_chart_native_template(password):
    image = yaml.safe_load((CHART / "values.yaml").read_text())["temporal"]["image"]
    env = {
        "POSTGRES_SEEDS": "sql.example.internal", "DB_PORT": "5544",
        "POSTGRES_USER": 'runtime "account+%/@:é', "PGPASSWORD": password,
        "DBNAME": "history-special db", "VISIBILITY_DBNAME": "visibility-special db",
        "BIND_ON_IP": "0.0.0.0", "TEMPORAL_BROADCAST_ADDRESS": "127.0.0.1",
    }
    command = ["docker", "run", "--rm", "--pull=never", "--network=none",
               "--entrypoint", "temporal-server", "--mount",
               f"type=bind,src={CHART / 'files/temporal-postgres.yaml'},dst=/moyai-config/development.yaml,readonly"]
    for key in env:
        command += ["-e", key]
    try:
        # The pinned render-config subcommand uses the directory interface;
        # --config-file is honored only by start. Both use the native loader.
        result = subprocess.run([*command, image, "--config", "/moyai-config", "render-config"], env={**os.environ, **env},
                                capture_output=True, text=True, timeout=60)
    except subprocess.TimeoutExpired:
        pytest.fail("Pinned Temporal config loader timed out; no credential output was displayed.", pytrace=False)
    assert result.returncode == 0, "Pinned Temporal config loader failed; inspect locally with credential-safe diagnostics."
    try:
        config = yaml.safe_load(result.stdout)
    except yaml.YAMLError:
        pytest.fail("Pinned Temporal config output was invalid YAML; no credential output was displayed.", pytrace=False)
    for store, database in (("default", env["DBNAME"]), ("visibility", env["VISIBILITY_DBNAME"])):
        sql = config["persistence"]["datastores"][store]["sql"]
        assert sql["databaseName"] == database
        assert sql["connectAddr"] == "sql.example.internal:5544"
        assert sql["user"] == quote(env["POSTGRES_USER"], safe="")
        # No credential belongs in the native config. The driver reads
        # PGPASSWORD without URI escaping or connection-attribute trimming.
        empty_or_masked_password = sql["password"] in ("", "******")
        assert empty_or_masked_password, "Native SQL config must not contain the runtime password."
        password_attribute = "password" in (sql.get("connectAttributes") or {})
        assert not password_attribute, "Native SQL config must preserve the PGPASSWORD environment default."
        assert sql["tls"]["enabled"] is True and sql["tls"]["enableHostVerification"] is True
        assert sql["tls"]["serverName"] == env["POSTGRES_SEEDS"]
    assert config["persistence"]["numHistoryShards"] == 4
    assert config["services"]["frontend"]["rpc"]["grpcPort"] == 7233
    assert config["dynamicConfigClient"]["filepath"] == "/etc/temporal/config/dynamicconfig/docker.yaml"
    # render-config redacts passwords; it cannot establish a lossless password
    # roundtrip. Actual SQL authentication must establish that separately.
    credential_forms = (password, quote(password, safe=""), quote_plus(password, safe=""),
                        json.dumps(password)[1:-1], json.dumps(password, ensure_ascii=False)[1:-1])
    disclosed = any(value in result.stdout + result.stderr for value in credential_forms)
    assert not disclosed, "Pinned server render-config disclosed a password."
