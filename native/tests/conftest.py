from __future__ import annotations

import gc
from functools import wraps

import product_database_fixtures as database_fixtures
import pytest
from temporalio.worker import Replayer, Worker

prepared_product_database = database_fixtures.prepared_product_database
product_database_template = database_fixtures.product_database_template


@pytest.fixture(autouse=True)
def collect_temporal_cycles(monkeypatch):
    collected = False

    def before_temporal(init):
        @wraps(init)
        def initialize(*args, **kwargs):
            nonlocal collected
            if not collected:
                # Pay for earlier tests' cycles before a worker/replayer starts
                # its two-second watchdog. Ordinary tests need no full-heap scan.
                gc.collect()
                collected = True
            return init(*args, **kwargs)
        return initialize

    for temporal_class in (Worker, Replayer):
        monkeypatch.setattr(temporal_class, "__init__", before_temporal(temporal_class.__init__))
