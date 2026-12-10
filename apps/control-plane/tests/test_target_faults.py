"""ADR 0035 4(c)/(d): a target declares which fault classes apply to it.

Absent `faults:` means every class, which is simple-rag's case, so nothing
changes for it. A class not declared is never claimed and never injected.
No network, no Docker, no model.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import yaml
from pydantic import ValidationError

from harness.faults.base import refuse_undeclared
from kavach import loop
from kavach.detection import base as det
from kavach.onboarding.manifest import Manifest

# simple-rag's own manifest, read-only: absent `faults:` must leave it as is.
TARGET_MANIFEST = Path(__file__).resolve().parents[4] / "Target_RAG-App" / "kavach.yaml"


def _manifest(**extra: Any) -> Manifest:
    if not TARGET_MANIFEST.is_file():
        pytest.skip("target repo not present")
    doc = yaml.safe_load(TARGET_MANIFEST.read_text(encoding="utf-8"))
    return Manifest.model_validate({**doc, **extra})


def test_absent_means_every_detector_unchanged() -> None:
    assert _manifest().faults is None
    assert loop.declared_specs(None) == det.registry.specs()


def test_only_declared_classes_are_evaluated() -> None:
    got = [s.fault_class for s in loop.declared_specs(["F07", "F01"])]
    order = [s.fault_class for s in det.registry.specs()]
    assert {"F01", "F02", "F06", "F07", "F08"} <= set(order)
    assert got == [c for c in order if c in ("F01", "F07")]


@pytest.mark.parametrize("bad", [[], ["F1"], ["f01"], ["F01", "F01"], ["retrieval"]])
def test_malformed_declarations_are_refused(bad: list[str]) -> None:
    with pytest.raises(ValidationError):
        _manifest(faults=bad)


def test_injection_of_an_undeclared_class_is_refused() -> None:
    refuse_undeclared(["F06"], None)          # absent: everything allowed
    refuse_undeclared(["f01"], ["F01", "F08"])
    with pytest.raises(SystemExit, match="F06"):
        refuse_undeclared(["F01", "F06"], ["F01", "F08"])


def test_f07_edits_the_target_s_own_prompt_file(tmp_path: Path) -> None:
    from harness.faults.f07_prompt_regression import (
        DEGRADED_PROMPT,
        PROMPT_FILE,
        F07PromptRegression,
        edit_for,
    )

    client: Any = object()
    rag = F07PromptRegression(client, tmp_path, **edit_for("simple-rag"))
    assert (rag.prompt_file, rag.degraded_prompt) == (PROMPT_FILE, DEGRADED_PROMPT)
    fab = F07PromptRegression(client, tmp_path, **edit_for("fabric"))
    assert fab.path == tmp_path / "summarize" / "system.md"
    assert "sentiment" in fab.degraded_prompt


def test_f07_round_trips_crlf_bytes_exactly(tmp_path: Path) -> None:
    """A CRLF checkout must hash as the target hashes it (raw bytes) and come
    back byte-identical on revert (Fabric on the Victus, 2026-12-08)."""
    import hashlib

    from harness.faults.f07_prompt_regression import F07PromptRegression, edit_for

    raw = b"# IDENTITY\r\nYou summarize.\r\n"
    f = tmp_path / "summarize" / "system.md"
    f.parent.mkdir()
    f.write_bytes(raw)

    class _Client:
        def config(self) -> dict[str, Any]:
            got = hashlib.sha256(f.read_bytes()).hexdigest()[:12]
            return {"prompt_version": {"files": {"summarize/system.md": got}}}

        def settings(self) -> dict[str, Any]:
            return {}

        def config_hash(self) -> str:
            return "h"

    fault = F07PromptRegression(_Client(), tmp_path, **edit_for("fabric"))  # type: ignore[arg-type]
    fault.inject()
    assert f.read_bytes() != raw
    fault.revert()
    assert f.read_bytes() == raw
