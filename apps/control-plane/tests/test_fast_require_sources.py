"""ADR 0035 4(a): a fast-set case may declare `require_sources: false`.

For a target with no retrieval there is no sources block to show, so its cases
pass on `keyword_present and non_refusal`. The default is True, and simple-rag's
set declares nothing, so its verdicts and its stored records are unchanged.
No network, no Docker, no model.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

from kavach.verification import fast

FIRST_TARGET_SET = Path(fast.__file__).with_name("fast_set.yaml")


class _Target:
    def __init__(self, answer: str) -> None:
        self.answer = answer

    def health(self, timeout: float = 10.0) -> dict[str, Any]:
        return {"status": "ok", "dependencies": {}}

    def ask(self, question: str, timeout: float = 240.0) -> str:
        return self.answer


def _set(tmp_path: Path, **case_extra: Any) -> Path:
    p = tmp_path / "set.yaml"
    p.write_text(yaml.safe_dump({
        "budget": {"max_duration_s": 120},
        "refusal_markers": ["don't know"],
        "sources_marker": "**sources:**",
        "cases": [{"id": "c1", "question": "q", "expected_keyword": "42", **case_extra}],
    }), encoding="utf-8")
    return p


def _run(path: Path, answer: str) -> fast.FastVerificationResult:
    client: Any = _Target(answer)
    return fast.run(client, path)


def test_the_first_target_set_declares_no_opt_out() -> None:
    cases = yaml.safe_load(FIRST_TARGET_SET.read_text("utf-8"))["cases"]
    assert all("require_sources" not in c for c in cases)


def test_default_still_requires_sources(tmp_path: Path) -> None:
    r = _run(_set(tmp_path), "It is 42.")
    assert not r.passed and not r.cases[0].sources_block


def test_default_record_is_unchanged(tmp_path: Path) -> None:
    case = _run(_set(tmp_path), "It is 42. **Sources:** x").to_dict()["cases"][0]
    assert set(case) == {"case_id", "passed", "keyword_present", "non_refusal",
                         "sources_block", "latency_s", "error"}


def test_opt_out_passes_without_sources_and_says_so(tmp_path: Path) -> None:
    r = _run(_set(tmp_path, require_sources=False), "It is 42.")
    assert r.passed
    assert r.to_dict()["cases"][0]["require_sources"] is False


def test_opt_out_still_fails_on_refusal_and_missing_keyword(tmp_path: Path) -> None:
    p = _set(tmp_path, require_sources=False)
    assert not _run(p, "I don't know, maybe 42.").passed
    assert not _run(p, "It is 41.").passed


def test_baseline_applies_the_same_rule() -> None:
    """Onboarding's own pass rule must match `fast.py`, or a target with no
    retrieval can be verified but never baselined (found on Fabric, 2026-12-08)."""
    from kavach.onboarding.baseline import CaseMeasurement

    def case(sources: bool, require: bool) -> CaseMeasurement:
        return CaseMeasurement("c", "q", "kw", True, True, sources, 1.0, require)

    assert case(sources=False, require=False).passed
    assert not case(sources=False, require=True).passed
    assert case(sources=True, require=True).passed
    assert not CaseMeasurement("c", "q", "kw", True, True, False, 1.0).passed
