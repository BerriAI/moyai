"""Retain complete broker responses separately from the content-free usage ledger."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

import httpx2 as httpx
from pydantic import BaseModel, ConfigDict
from sqlalchemy import update

from .storage import ObjectStore

if TYPE_CHECKING:
    from .product_inference import Admission

MAX_RESULT_BYTES = 32 * 1024 * 1024
MAX_MEMORY_REVIEW_RESPONSE_BYTES = 8 * 1024 * 1024
RESPONSE_HEADERS = ("content-type", "content-encoding", "x-litellm-call-id", "x-request-id")


def response_limit(surface: str) -> int:
    """Apply the same bound during retention and HTTP forwarding."""
    return MAX_MEMORY_REVIEW_RESPONSE_BYTES if surface in {"memory_review", "skill_learning"} else MAX_RESULT_BYTES


class RetainedResponse(BaseModel):
    model_config = ConfigDict(ser_json_bytes="base64", val_json_bytes="base64", frozen=True)

    version: Literal[1]
    status: int
    headers: dict[str, str]
    body: bytes


async def retained_response(objects: ObjectStore, reference: str, request: httpx.Request) -> httpx.Response:
    from .product_inference import InferenceAdmissionError

    try:
        saved = RetainedResponse.model_validate_json(await objects.get(reference))
    except Exception:  # noqa: BLE001 - fixed safe failure, never retry inference on storage errors
        # Storage failure never authorizes another provider request.
        raise InferenceAdmissionError("The retained model result is unavailable; no request was repeated.") from None
    return httpx.Response(saved.status, headers=saved.headers, stream=httpx.ByteStream(saved.body), request=request)


class ModelResult:
    """One bounded wire result, published only after a complete provider response."""

    def __init__(self, admission: Admission, response: httpx.Response):
        self.admission = admission
        self.limit = response_limit(admission.capture.activity.scope.surface)
        self.status = response.status_code
        self.headers = {name: response.headers[name] for name in RESPONSE_HEADERS if name in response.headers}
        self.body = bytearray()

    def feed(self, chunk: bytes) -> None:
        from .product_inference import InferenceAdmissionError

        if len(self.body) + len(chunk) > self.limit:
            raise InferenceAdmissionError("The model result exceeds its recovery bound; do not repeat the request.")
        self.body.extend(chunk)

    async def save(self) -> None:
        from .product_inference import InferenceAdmissionError, ProductInferenceRequest

        service = self.admission.service
        reference = await service.objects.put(RetainedResponse(
            version=1, status=self.status, headers=self.headers, body=bytes(self.body),
        ).model_dump_json().encode())
        async with service.database.sessions.begin() as db:
            changed = await db.scalar(update(ProductInferenceRequest).where(
                ProductInferenceRequest.id == self.admission.id,
                ProductInferenceRequest.status != "not_dispatched",
                ProductInferenceRequest.result_object.is_(None),
            ).values(result_object=reference).returning(ProductInferenceRequest.id))
            if changed is None:
                raise InferenceAdmissionError("The admitted model result could not be published.")
