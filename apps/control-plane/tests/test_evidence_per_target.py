"""ADR 0038: the RCA evidence frame, the validator and the prompt per target.

simple-rag declares no `evidence:` section, so its frame must stay byte for
byte what every stored result was measured on. `data/simple_rag_frame.txt` was
rendered by the code BEFORE this change from the same stubbed inputs. Fabric
declares a no-retrieval frame. No network, no Docker, no model.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from kavach.detection import base as det
from kavach.onboarding.manifest import EvidenceContract, load
from kavach.rca import evidence as ev
from kavach.rca.engine import PROMPT_PATH
from kavach.rca.evidence import EvidenceFrame
from kavach.rca.schema import Diagnosis
from kavach.rca.validate import validate
from kavach.verification.fast import CaseResult, FastVerificationResult

HERE = Path(__file__).parent
FABRIC = HERE.parents[3] / "targets" / "fabric" / "kavach.yaml"


class _Client:
    def config(self, timeout: float = 10.0) -> dict[str, Any]:
        return {"settings": {"rerank_threshold": 0.35, "llm_model": "llama3.2",
                             "llm_base_url": "u", "max_tokens": 2,
                             "chaos_enabled": False, "llm_timeout_s": 30},
                "config_hash": "abc",
                "prompt_version": {"files": {"answer.txt": "x1", "system.txt": "y"}}}


def _frame(**kw: Any) -> EvidenceFrame:
    vals = iter([0.6, float("nan"), 0.0, 30, 2, 0.0, 3.1, None, 0.0])
    fr = FastVerificationResult(
        cases=[CaseResult("c1", "q", "kw", True, True, False, 2.0)],
        total_s=5, health_ok=True)
    return ev.collect(
        _Client(), "p", lambda _u, _e: next(vals), fr,  # type: ignore[arg-type]
        baseline_rerank_threshold=0.35, include_logs=False,
        baseline_settings={"rerank_threshold": 0.35, "max_tokens": 0},
        baseline_config_hash="def",
        baseline_prompt_files={"answer.txt": "x0", "system.txt": "y"}, **kw)


def test_simple_rag_frame_is_byte_identical() -> None:
    want = (HERE / "data" / "simple_rag_frame.txt").read_text(encoding="utf-8")
    assert _frame().render() == want


def _fabric_spec() -> EvidenceContract:
    if not FABRIC.is_file():
        pytest.skip("Fabric checkout not beside this repository")
    spec = load(FABRIC).evidence
    assert spec is not None
    return spec


def test_fabric_frame_carries_only_what_fabric_has() -> None:
    f = _frame(spec=_fabric_spec(), declared_services=["fabric"],
               declared_corpus_chunks=0)
    names = [i.name for i in f.items if i.kind == "metric"]
    assert names == ["llm_error_ratio", "llm_generation_latency_p95",
                     "chat_error_ratio", "corpus_chunks"]
    s01 = f.by_id("EV-S01")
    s02 = f.by_id("EV-S02")
    assert s01 is not None and s01.value == "fabric"
    assert s02 is not None and s02.value == "fabric"
    assert f.by_id("EV-B01") is None, "no retrieval, so no rerank baseline"
    # Fixed ids: the RCA prompt names EV-C08.
    c08 = f.by_id("EV-C08")
    assert c08 is not None and c08.name == "prompt_file_hashes"
    assert "database" not in f.render() and "919.pdf" not in f.render()
    assert not f.problems


def _f08(service: str = "fabric") -> tuple[Diagnosis, det.Detection]:
    d = Diagnosis.model_validate({
        "fault_class": "F08", "fault_name": "config_regression",
        "service": service, "confidence": 0.9,
        "evidence_ids": ["EV-C04", "EV-C07"],
        "reasoning": "EV-C04 max_tokens 2 vs baseline 0; EV-C07 hash differs",
        "candidate_repair": "rollback_config", "rejected_alternatives": []})
    detection = det.Detection(verdict=det.Verdict.FAULT, fault_class="F08",
                              fault_name="config_regression", service=service)
    return d, detection


def _fabric_frame(corpus: float, settings: bool = True) -> EvidenceFrame:
    f = EvidenceFrame(declared_corpus_chunks=0,
                      known_good={"settings": settings, "prompts": True, "rerank": False})
    f.add(eid="EV-C04", kind="config", name="max_tokens", value=2)
    f.add(eid="EV-C07", kind="config", name="config_hash", value="a")
    f.add(eid="EV-M04", kind="metric", name="corpus_chunks", value=corpus)
    return f


def test_fabric_f08_is_accepted_on_declared_facts() -> None:
    d, detection = _f08()
    r = validate(d, _fabric_frame(0.0), detection, 0.75, {"fabric"})
    assert r.rejection_reasons == []


def test_a_corpus_on_a_no_corpus_target_is_refused() -> None:
    d, detection = _f08()
    r = validate(d, _fabric_frame(5.0), detection, 0.75, {"fabric"})
    assert any("corpus_intact" in x for x in r.rejection_reasons)


def test_no_captured_settings_is_refused() -> None:
    d, detection = _f08()
    r = validate(d, _fabric_frame(0.0, settings=False), detection, 0.75, {"fabric"})
    assert any("baseline_available" in x for x in r.rejection_reasons)


def test_backend_is_not_a_fabric_service() -> None:
    d, detection = _f08(service="backend")
    r = validate(d, _fabric_frame(0.0), detection, 0.75, {"fabric"})
    assert any("service_declared" in x for x in r.rejection_reasons)


def test_no_retrieval_prompt_differs_only_by_retrieval() -> None:
    base = PROMPT_PATH.read_text(encoding="utf-8")
    nr = PROMPT_PATH.with_name("diagnose_no_retrieval.txt").read_text(encoding="utf-8")
    for slot in ("{repairs}", "{evidence}"):
        assert slot in nr
    for word in ("grounding", "rerank", "kept_chunks", "db_pool"):
        assert word in base and word not in nr
    assert "EV-C08" in nr


def test_evidence_must_name_a_declared_service() -> None:
    if not FABRIC.is_file():
        pytest.skip("Fabric checkout not beside this repository")
    import yaml
    doc = yaml.safe_load(FABRIC.read_text(encoding="utf-8"))
    doc["evidence"]["application_service"] = "backend"
    from kavach.onboarding.manifest import Manifest
    with pytest.raises(ValidationError, match="not a declared service"):
        Manifest.model_validate(doc)
    doc["evidence"]["application_service"] = "fabric"
    doc["evidence"]["config_keys"] = [f"k{i}" for i in range(7)]
    with pytest.raises(ValidationError, match="at most 6"):
        Manifest.model_validate(doc)


def test_a_no_retrieval_capture_is_selectable_only_when_asked(tmp_path: Path) -> None:
    """Fabric's capture has no rerank threshold. simple-rag's selection
    (need_rerank, the default) still skips such a capture."""
    import json

    from kavach.api.runner import newest_baseline_doc
    (tmp_path / "baseline-fabric-20261208T074752+0000.json").write_text(
        json.dumps({"healthy": True, "rerank_threshold": None,
                    "settings": {"max_tokens": 0}}), encoding="utf-8")
    assert newest_baseline_doc(tmp_path, "fabric") == ({}, "")
    doc, name = newest_baseline_doc(tmp_path, "fabric", need_rerank=False)
    assert doc["settings"] == {"max_tokens": 0} and name.startswith("baseline-fabric")


def test_prompt_digests_without_captured_text_are_not_a_known_good() -> None:
    """Check 9 asks whether a rollback has something to restore. Digests
    alone restore nothing, so a frame built from them must say so."""
    assert (_frame().known_good or {})["prompts"] is True  # old callers: unchanged
    assert (_frame(prompts_restorable=False).known_good or {})["prompts"] is False
