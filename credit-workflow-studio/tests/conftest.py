"""Test helpers. Tests may use the generator to build mutated fixtures in a
temp folder. The application itself never imports the generator."""
from __future__ import annotations

import sys
import uuid
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import generate_packages as gen  # noqa: E402
from studio.store import Store  # noqa: E402


@pytest.fixture
def build(tmp_path):
    """build(name, mutate=None, extra_files=None) -> path of a variant ZIP."""
    counter = iter(range(1000))

    def _build(name: str, mutate=None, extra_files=None) -> Path:
        spec = gen.alternative_spec() if name == "04_liquidity_alternative" else gen.default_spec()
        if mutate:
            mutate(spec)
        return gen.build_package(name, spec, tmp_path / f"v{next(counter)}", extra_files)

    return _build


@pytest.fixture
def store(tmp_path) -> Store:
    return Store(tmp_path / "test.db")


@pytest.fixture
def sid() -> str:
    return uuid.uuid4().hex
