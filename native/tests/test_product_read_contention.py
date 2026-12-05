"""Real PostgreSQL read/pool regressions; supplementary to deployed-app proof."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Protocol

import httpx
import pytest
import test_product_authority as authority_fixtures
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import AsyncEngine

from moyai.database import Database
from moyai.models import User
from moyai.product_identity import ProductIdentityAdapter, ProductPrincipal
from moyai.runtime import Runtime
from moyai.settings import Settings

pytestmark = pytest.mark.skipif(
    not os.getenv("MOYAI_TEST_POSTGRES"), reason="Set a disposable local PostgreSQL URL.",
)
product_database = authority_fixtures.product_database
admitted_product = authority_fixtures.admitted_product


class AdmittedProduct(Protocol):
    database: Database
    adapter: ProductIdentityAdapter
    source: AsyncEngine
    schema: str
    settings: Settings
    subject: str
    actor: User
    principal: ProductPrincipal


@dataclass(frozen=True)
class ReadProduct:
    runtime: Runtime
    identity: ProductIdentityAdapter
    writer: AsyncEngine
    client: httpx.AsyncClient
    actor: User
    principal: ProductPrincipal
    session_id: str
    app: FastAPI
