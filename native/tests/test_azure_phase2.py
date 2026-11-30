import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from app.blob_storage import ObjectStorage as ProductObjectStorage
from app.config import Settings as ProductSettings
from azure.containerapps.sandbox import Sandbox, Snapshot
from azure.core.exceptions import ResourceExistsError
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter

from moyai.activities import save_computer
from moyai.azure_control import AzureControl, AzureVM, parse_azure_snapshot
from moyai.contracts import NewMessage
from moyai.models import Session
from moyai.security import Security
from moyai.settings import Settings
from moyai.storage import ObjectStore
from moyai.workspace_recovery import checkpoint, prepare_workspace

REFERENCE = {"provider": "azure", "id": "azure:eastus2:sbg-moyai:sb-orig"}
SNAPSHOT_ID = "azure:snapshot:eastus2:sbg-moyai:snap-001"


def azure_settings(**kwargs):
    defaults = {
        "_env_file": None,
        "sandbox_provider": "azure",
        "azure_subscription_id": "11111111-2222-3333-4444-555555555555",
        "azure_resource_group": "rg-moyai-prod",
        "azure_location": "eastus2",
        "azure_sandbox_group": "sbg-moyai",
        "encryption_key": "0123456789abcdef0123456789abcdef",
    }
    defaults.update(kwargs)
    return Settings(**defaults)


@pytest.mark.parametrize("bad_snapshot", [
    "lambda:us-east-1:bucket:prefix/checkpoints/a.json",
    "azure:snapshot:westus2:sbg-moyai:snap-001",
    "azure:snapshot:eastus2:other-group:snap-001",
    "azure:vm:eastus2:sbg-moyai:snap-001",
    "azure:snapshot:eastus2:sbg-moyai:",
])
async def test_snapshot_reference_cannot_cross_sandbox_group(bad_snapshot):
    configured = azure_settings()
    with pytest.raises(ValueError):
        parse_azure_snapshot(configured, bad_snapshot)

    control = AzureControl(configured)
    control.verify_snapshot = AsyncMock()
    with pytest.raises(ValueError):
        await control.create("restore:1", checkpoint=bad_snapshot)
    control.verify_snapshot.assert_not_awaited()


async def test_azure_vm_checkpoint_verifies_and_returns_canonical_identity():
    control = AzureControl(azure_settings())
    control.verify_snapshot = AsyncMock()
    vm = AzureVM(control, Sandbox(id="sb-orig", state="Running"))

    poller = SimpleNamespace(result=AsyncMock(return_value=Snapshot(id="snap-001", status="Succeeded")))
    sc = SimpleNamespace(begin_create_snapshot=AsyncMock(return_value=poller))

    async def run_sc(name, fn):
        return await fn(sc)

    vm._with_sandbox_client = AsyncMock(side_effect=run_sc)

    canonical, timings = await vm.checkpoint()
    assert canonical == SNAPSHOT_ID
    assert "total_seconds" in timings
    control.verify_snapshot.assert_awaited_once_with("snap-001")


async def test_azure_checkpoint_settlement_and_cold_followup_restore(runtime, actor, active, monkeypatch):
    session, turn, prepared = active
    runtime.settings.azure_location = "eastus2"
    runtime.settings.azure_sandbox_group = "sbg-moyai"
    monkeypatch.setattr("moyai.activities.current", lambda: runtime)

    conversation = ConversationTypeAdapter.dump_json(Conversation(
        conversation_id=prepared.scope.conversation_id,
    )).decode()
    assert await runtime.database.save_result(
        prepared.scope,
        conversation=conversation,
        output="Azure Phase 2 OK",
        workspace=REFERENCE,
        usage={},
        checkpoint_workspace=True,
    )
    capture = AsyncMock(return_value=SNAPSHOT_ID)
    runtime.database.answers.snapshots = SimpleNamespace(capture=capture)
    await save_computer(turn.id, REFERENCE)

    async with runtime.database.sessions() as db:
        saved = await db.get(Session, session.id)
        assert checkpoint(saved.snapshot).workspace == REFERENCE
        assert checkpoint(saved.snapshot).image_id == SNAPSHOT_ID
        assert saved.status == "idle" and not saved.save_warning

    followup = await runtime.admission.submit(actor, session.id, NewMessage(prompt="Continue", request_key="next"))
    await runtime.database.claim_next()
    prepared_next = await runtime.admission.prepare(followup.id)

    create = AsyncMock(return_value=SimpleNamespace(id="azure:eastus2:sbg-moyai:sb-restored"))
    control = SimpleNamespace(
        get=AsyncMock(return_value=SimpleNamespace(alive=AsyncMock(return_value=False))),
        create=create,
    )
    monkeypatch.setattr("moyai.azure_control.AzureControl", lambda settings: control)

    result = await prepare_workspace(runtime, prepared_next)
    assert result.workspace == {"provider": "azure", "id": "azure:eastus2:sbg-moyai:sb-restored"}
    assert create.await_args.kwargs["checkpoint"] == SNAPSHOT_ID

    async with runtime.database.sessions() as db:
        saved = await db.get(Session, session.id)
        assert saved.snapshot is None
        assert json.loads(saved.workspace) == result.workspace


def test_azure_object_storage_settings_validation():
    with pytest.raises(ValueError, match="AZURE_STORAGE_ACCOUNT_URL"):
        azure_settings(artifact_provider="azure", artifact_bucket="moyai-artifacts")

    with pytest.raises(ValueError, match="HTTPS"):
        azure_settings(
            artifact_provider="azure",
            artifact_bucket="moyai-artifacts",
            azure_storage_account_url="http://myaccount.blob.core.windows.net",
        )

    valid = azure_settings(
        artifact_provider="azure",
        artifact_bucket="moyai-artifacts",
        azure_storage_account_url="https://myaccount.blob.core.windows.net",
    )
    assert valid.artifact_provider == "azure"


async def test_native_object_store_azure_blob_roundtrip_and_idempotency(monkeypatch):
    blobs: dict[str, bytes] = {}

    class FakeContainerClient:
        def __init__(self, *, account_url, container_name, credential, **kwargs):
            self.account_url = account_url
            self.container_name = container_name

        async def upload_blob(self, *, name, data, overwrite, content_type):
            assert overwrite is False
            if name in blobs:
                raise ResourceExistsError("already exists")
            blobs[name] = data

        async def download_blob(self, name):
            raw = blobs[name]
            return SimpleNamespace(readall=AsyncMock(return_value=raw))

        async def close(self):
            pass

    monkeypatch.setattr("azure.storage.blob.aio.ContainerClient", FakeContainerClient)
    monkeypatch.setattr(
        "azure.identity.aio.DefaultAzureCredential",
        lambda **kw: SimpleNamespace(close=AsyncMock()),
    )

    configured = azure_settings(
        artifact_provider="azure",
        artifact_bucket="moyai-native",
        artifact_prefix="tenant-a",
        azure_storage_account_url="https://corpstorage.blob.core.windows.net/",
    )
    security = Security(configured.master_key)
    store = ObjectStore(configured, security)
    assert store.client is None
    assert store.azure_endpoint == "https://corpstorage.blob.core.windows.net"

    payload = b"encrypted-temporal-offload-payload-azure-blob"
    digest1 = await store.put(payload)
    # Second put hits ResourceExistsError and succeeds idempotently
    digest2 = await store.put(payload)
    assert digest1 == digest2
    assert len(blobs) == 1
    assert await store.get(digest1) == payload

    # Tampering detection
    key = next(iter(blobs))
    blobs[key] = security.seal(b"tampered").encode()
    with pytest.raises(ValueError, match="integrity"):
        await store.get(digest1)


def test_product_blob_storage_azure_roundtrip_and_tamper_rejection(monkeypatch, tmp_path):
    blobs: dict[str, bytes] = {}

    class FakeSyncContainerClient:
        def __init__(self, *, account_url, container_name, credential, **kwargs):
            self.account_url = account_url
            self.container_name = container_name

        def upload_blob(self, *, name, data, overwrite, content_type, validate_content=True, length=None):
            assert overwrite is False
            if name in blobs:
                raise ResourceExistsError("exists")
            raw = data.read() if hasattr(data, "read") else data
            blobs[name] = raw

        def download_blob(self, name):
            raw = blobs[name]
            return SimpleNamespace(size=len(raw), chunks=lambda: iter([raw[:5], raw[5:]]))

        def close(self):
            pass

    monkeypatch.setattr("azure.storage.blob.ContainerClient", FakeSyncContainerClient)
    monkeypatch.setattr("azure.identity.DefaultAzureCredential", lambda **kw: SimpleNamespace(close=lambda: None))

    prod_settings = ProductSettings(
        _env_file=None,
        object_storage_provider="azure",
        azure_storage_account_url="https://corpstorage.blob.core.windows.net",
        object_storage_bucket="moyai-product",
        object_storage_prefix="prod",
    )
    storage = ProductObjectStorage(prod_settings)
    ref = storage.put(b"hello-azure-product-blob")
    assert ref.startswith("azblob:")
    assert storage.read(ref, limit=1024) == b"hello-azure-product-blob"

    sample_file = tmp_path / "artifact.txt"
    sample_file.write_bytes(b"streamed-file-content")
    file_ref = storage.put_file(sample_file)
    assert file_ref.startswith("azblob:")
    assert storage.read(file_ref, limit=1024) == b"streamed-file-content"

    # Reject cross-provider s3: reference when configured for azure
    s3_ref = "s3:" + ref.split(":", 1)[1]
    with pytest.raises(HTTPException) as exc_info:
        storage.read(s3_ref, limit=1024)
    assert exc_info.value.status_code == 503
