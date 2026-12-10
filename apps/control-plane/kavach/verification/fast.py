"""Fast verification — the three deterministic probes (FR-07).

Shared by baseline capture and by the healing loop deliberately: a verification
result is only comparable to a baseline if both were produced by the same code.
Two implementations of "did the fast set pass" would drift, and the drift would
show up as a false heal.

All checks are string operations (FR-07b). No LLM judge, no embedding
similarity, no RAGAS, no cloud API, and therefore nothing nondeterministic in
the recovery path.
"""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from kavach.target import TargetClient, TargetError

# Mirrors the target's own refusal strings in rag.py.
REFUSAL_MARKERS = ("don't know", "do not know", "no mention", "don't have any documents")
SOURCES_MARKER = "**sources:**"


@dataclass
class CaseResult:
    case_id: str
    question: str
    expected_keyword: str
    keyword_present: bool
    non_refusal: bool
    sources_block: bool
    latency_s: float
    error: str = ""
    # ADR 0035 4(a). False only for a target with no retrieval, declared per
    # case in its fast set. Default True: simple-rag is unchanged.
    require_sources: bool = True

    @property
    def passed(self) -> bool:
        """All three must hold, unless the case declares `require_sources: false`.

        For a RAG target sources_block is not optional: an answer the model produced
        from its own parameters would satisfy the other two while proving nothing
        about retrieval, and would report healthy with retrieval destroyed. A target
        with no retrieval has no sources block to show, and its cases must use
        facts the model cannot know without the target, for the same reason.
        """
        grounded = self.sources_block or not self.require_sources
        return self.keyword_present and self.non_refusal and grounded


@dataclass
class FastVerificationResult:
    cases: list[CaseResult] = field(default_factory=list)
    total_s: float = 0.0
    budget_s: int = 120
    health_ok: bool = False
    health_detail: str = ""
    # True when the cases were asked at once (ADR 0026). `total_s` is then the
    # slowest case, not the sum, which anything reading the time must know.
    parallel: bool = False

    @property
    def quality_ok(self) -> bool:
        return bool(self.cases) and all(c.passed for c in self.cases)

    @property
    def within_budget(self) -> bool:
        return self.total_s <= self.budget_s

    @property
    def passed(self) -> bool:
        """Probe 1 health, probe 2 latency budget, probe 3 quality."""
        return self.health_ok and self.quality_ok and self.within_budget

    @property
    def pass_rate(self) -> float:
        return (sum(c.passed for c in self.cases) / len(self.cases)) if self.cases else 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "health_ok": self.health_ok,
            "health_detail": self.health_detail,
            "quality_ok": self.quality_ok,
            "within_budget": self.within_budget,
            "pass_rate": self.pass_rate,
            "total_s": round(self.total_s, 2),
            "budget_s": self.budget_s,
            "parallel": self.parallel,
            "cases": [
                {
                    "case_id": c.case_id,
                    "passed": c.passed,
                    "keyword_present": c.keyword_present,
                    "non_refusal": c.non_refusal,
                    "sources_block": c.sources_block,
                    "latency_s": round(c.latency_s, 2),
                    "error": c.error,
                    # Only when set, so simple-rag's stored records are unchanged.
                    **({} if c.require_sources else {"require_sources": False}),
                }
                for c in self.cases
            ],
        }

    def render(self) -> str:
        lines = [
            f"Fast verification: {'PASS' if self.passed else 'FAIL'}",
            f"  health      {'ok' if self.health_ok else 'FAIL'}  {self.health_detail}",
            f"  budget      {self.total_s:.1f}s / {self.budget_s}s"
            f"  {'ok' if self.within_budget else 'EXCEEDED'}",
            f"  quality     {self.pass_rate:.0%}",
        ]
        for c in self.cases:
            bits = (f"kw={c.keyword_present} nonref={c.non_refusal} "
                    f"grounded={c.sources_block}")
            lines.append(f"    [{'PASS' if c.passed else 'FAIL'}] {c.case_id} "
                         f"{c.latency_s:5.1f}s  {bits}" + (f"  {c.error}" if c.error else ""))
        return "\n".join(lines)


def load_cases(path: str | Path) -> tuple[list[dict[str, Any]], int]:
    doc = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    cases = doc.get("cases", [])
    budget = int((doc.get("budget") or {}).get("max_duration_s", 120))
    return cases, budget


def load_markers(path: str | Path) -> tuple[tuple[str, ...], str]:
    """The refusal strings and sources marker THIS set declares.

    ADDED 2026-11-03. `fast_set.yaml` has always declared `refusal_markers`
    and `sources_marker`, and `fast.py` has always ignored them in favour of
    the module constants above. For the first target that is invisible,
    because the two happen to say the same thing - the constants were written
    from that set and kept in step by hand.

    It stops being invisible with a second target. LightRAG refuses with
    "I'm sorry, but the information you provided does not contain…" and marks
    its citations with "### References"; against the hardcoded values its
    `non_refusal` check would pass ON a refusal, and its `sources_block`
    check could never pass at all. A verification set that reports success on
    a refusal is the failure mode this project cares most about.

    Returns the module defaults when a set declares neither, so the first
    target's behaviour is unchanged - and its set declares exactly those
    values, which `test_fast_set_markers.py` asserts.

    Everything is lowercased here because the comparison in `run` is against
    a lowercased answer; the first target writes `**Sources:**` with capitals
    and the constant is lowercase, so a case-preserving read would have
    silently broken it.
    """
    doc = yaml.safe_load(Path(path).read_text(encoding="utf-8")) or {}
    declared = doc.get("refusal_markers")
    markers = (tuple(str(m).lower() for m in declared)
               if declared else REFUSAL_MARKERS)
    marker = str(doc.get("sources_marker") or SOURCES_MARKER).lower()
    return markers, marker


def resolve_set(declared: str, kavach_root: str | Path) -> Path | None:
    root = Path(kavach_root)
    for candidate in (root / declared, root / "apps/control-plane" / declared):
        if candidate.is_file():
            return candidate
    return None


def run(
    client: TargetClient,
    fast_set_path: str | Path,
    check_health: bool = True,
    parallel: bool = False,
) -> FastVerificationResult:
    """Run the set. Serially unless `parallel`, which asks every case at once.

    `parallel` is for DETECTION only (ADR 0026); the loop verifies a repair
    serially. The budget was set for a serial run. In parallel the wall time is
    the slowest case, not the sum, so the same budget is about 3x looser, and a
    repair that left the target slow could pass verification. Measured
    2026-11-12: healthy 17.7s -> 11.3s, under F02 234s -> 83s, the same verdict
    in all 30 runs.
    """
    cases, budget = load_cases(fast_set_path)
    # The set's own vocabulary, not the module's. See `load_markers`: this is
    # a no-op for the first target, whose set declares exactly the constants.
    refusal_markers, sources_marker = load_markers(fast_set_path)
    result = FastVerificationResult(budget_s=budget, parallel=parallel)

    if check_health:
        try:
            h = client.health()
            result.health_ok = h.get("status") == "ok"
            deps = h.get("dependencies", {})
            result.health_detail = ", ".join(
                f"{k}={'ok' if v.get('ok') else 'FAIL'}" for k, v in deps.items()
            )
        except TargetError as exc:
            result.health_ok = False
            result.health_detail = str(exc)
    else:
        result.health_ok = True
        result.health_detail = "skipped"

    def ask(case: dict[str, Any]) -> CaseResult:
        cid = str(case.get("id", "?"))
        q = str(case["question"])
        kw = str(case["expected_keyword"])
        need_sources = bool(case.get("require_sources", True))
        t0 = time.perf_counter()
        try:
            answer = client.ask(q)
        except TargetError as exc:
            return CaseResult(cid, q, kw, False, False, False,
                              time.perf_counter() - t0, str(exc),
                              require_sources=need_sources)
        low = answer.lower()
        return CaseResult(
            case_id=cid, question=q, expected_keyword=kw,
            keyword_present=kw.lower() in low,
            non_refusal=not any(m in low for m in refusal_markers),
            sources_block=sources_marker in low,
            latency_s=time.perf_counter() - t0,
            require_sources=need_sources,
        )

    started = time.perf_counter()
    if parallel and cases:
        with ThreadPoolExecutor(max_workers=len(cases)) as pool:
            result.cases = list(pool.map(ask, cases))   # keeps the set's order
    else:
        result.cases = [ask(c) for c in cases]
    result.total_s = time.perf_counter() - started
    return result
