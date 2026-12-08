"""Evidence normalisation — the frame the RCA engine reasons over.

Collects real signals from the running system into stable, individually
citable items. The LLM cites items by ID, and validation then checks every
cited ID against this frame, which is what makes a diagnosis auditable rather
than merely plausible (FR-10, UX-04).

IDs are stable and short (`EV-M01`, `EV-C01`, …) so they survive the ~768-token
compression budget the decision model will later impose, and so a human reading
the audit trail can resolve a citation by eye.

TWO THINGS DELIBERATELY EXCLUDED

User content. The target logs `Received chat question: '<question>'`, which is
user data. Those lines are filtered out before anything reaches the model: token
counts are telemetry, question text is not (FR-28). Shipping the corpus or user
questions into a prompt would also make the evidence frame a data-egress path.

Interpretation. Each item carries its observed value and the healthy
expectation, never a verdict. The deterministic detector forms verdicts; if
this module pre-chewed the answer, the LLM would be grading my conclusion
instead of the evidence, and the comparison between the two would be worthless.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from kavach.executor.adapters import docker as docker_adapter
from kavach.promscope import scope
from kavach.target import TargetClient, TargetError
from kavach.verification.fast import FastVerificationResult

if TYPE_CHECKING:
    from kavach.onboarding.manifest import EvidenceContract

# Signals the detector and RCA share, so both reason over the same numbers.
METRIC_QUERIES: dict[str, str] = {
    "retrieval_top_similarity_p50": (
        "histogram_quantile(0.50, sum by (le) "
        "(rate(ragapp_retrieval_top_similarity_bucket[10m])))"
    ),
    # [1m], matching `retrieval_collapse.QUERIES["kept_chunks_mean"]` exactly.
    # A frame that showed the model a DIFFERENT number from the one the
    # deterministic verdict rests on would invite the two to disagree for a
    # reason neither could explain - which already happened once with F01's
    # error ratio, and is what `test_both_detectors_read_the_same_error_signal`
    # exists to prevent. `test_the_frame_and_the_detector_read_kept_chunks_
    # identically` now pins this pair the same way.
    "retrieval_kept_chunks_mean": (
        "rate(ragapp_retrieval_kept_chunks_sum[1m]) "
        "/ (rate(ragapp_retrieval_kept_chunks_count[1m]) > 0)"
    ),
    "retrieval_empty_context_ratio": (
        "(sum(rate(ragapp_retrieval_empty_context_total[1m])) or vector(0)) "
        "/ clamp_min(sum(rate(ragapp_retrieval_kept_chunks_count[1m])), 1e-9)"
    ),
    "corpus_chunks": "ragapp_corpus_chunks",
    "corpus_files": "ragapp_corpus_files",
    # 2m and `!= "ok"`, matching detection/endpoint_outage.py exactly. It was
    # 5m and `== "error"`: a different window AND a different label predicate
    # from the detector that decides on this signal, so the model could be
    # shown one number while the verdict rested on another.
    "llm_error_ratio": (
        '(sum(rate(ragapp_llm_requests_total{outcome!="ok"}[2m])) or vector(0)) '
        "/ clamp_min(sum(rate(ragapp_llm_requests_total[2m])), 1e-9)"
    ),
    # 2m, matching detection/latency_degradation.py, for the same reason as
    # `llm_error_ratio` above. It was 5m, which did not matter while no
    # detector decided on it; F02's detector now does (2026-11-10).
    "llm_generation_latency_p95": (
        "histogram_quantile(0.95, sum by (le) "
        '(rate(ragapp_llm_duration_seconds_bucket{operation="generation"}[2m])))'
    ),
    "db_pool_in_use": "max(ragapp_db_pool_in_use)",
    "chat_error_ratio": (
        '(sum(rate(http_requests_total{handler="/v1/chat",status="5xx"}[5m])) or vector(0))'
        ' / clamp_min(sum(rate(http_requests_total{handler="/v1/chat"}[5m])), 1e-9)'
    ),
}

# The ceiling this frame STATES for `llm_error_ratio`, as a number and not only
# inside the prose below.
#
# WHY IT IS A CONSTANT, 2026-11-02. It was only ever a substring of the
# expectation string, so the harness's `drain()` could not read it and drained
# against the F01 DETECTOR's firing threshold instead (0.50 - "half of all
# calls failing is not noise"). Those two numbers answer different questions:
# 0.50 is "is this an endpoint outage?", 0.20 is "is this value worth putting
# in front of the model as abnormal?". Draining to the larger one left the
# frame stating 0.2697 against an expectation of < 0.20 - a second anomaly
# beside the real one - and the model drifted to its F06 attractor. Act 2 of
# `make scenario` failed twice that way before the cause was found.
#
# That is the seventh instance of one root cause in this project: two
# components reading the same windowed metric by different numbers.
FRAME_ERROR_RATIO_CEILING = 0.20

# Healthy expectations, from the captured baseline. Stated so the model can see
# observed-vs-expected without being handed a conclusion.
HEALTHY_EXPECTATION: dict[str, str] = {
    "retrieval_top_similarity_p50": ">= 0.50 (measured healthy 0.658)",
    "retrieval_kept_chunks_mean": ">= 1.0 (measured healthy 2.73)",
    "retrieval_empty_context_ratio": "< 0.20 (measured healthy 0.0)",
    "corpus_chunks": "30 (the onboarded corpus)",
    "corpus_files": "2 (919.pdf, 1662.pdf)",
    # `:.2f` deliberately: the bare float renders as "0.2" and this string is
    # prompt text the model reads. The wording must not change.
    "llm_error_ratio": f"< {FRAME_ERROR_RATIO_CEILING:.2f} (measured healthy 0.0)",
    "llm_generation_latency_p95": "< 4.0s (measured healthy 0.94s)",
    "db_pool_in_use": "well under the max of 10 (measured healthy 0)",
    "chat_error_ratio": "< 0.05 (measured healthy 0.0)",
}

# Log lines worth showing. Anything matching USER_CONTENT is dropped first.
LOG_SIGNAL = re.compile(
    r"Reranked|kept \d+ chunks|Cannot connect|timed out|Error|ERROR|Traceback"
    r"|expansion queries|Failed",
)
USER_CONTENT = re.compile(
    r"Received chat question|Generated Queries for expansion|answer=|question=",
)


@dataclass
class EvidenceItem:
    eid: str
    kind: str          # metric | config | verification | health | log | baseline
    name: str
    value: Any
    expected: str = ""
    note: str = ""

    def render(self) -> str:
        line = f"{self.eid} [{self.kind}] {self.name} = {self.value}"
        if self.expected:
            line += f"  (healthy: {self.expected})"
        if self.note:
            line += f"  — {self.note}"
        return line


@dataclass
class EvidenceFrame:
    """Everything RCA is allowed to see, and the only source of valid citations."""

    collected_at: str = ""
    items: list[EvidenceItem] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)
    # Facts the validator needs and the model does not (ADR 0038). None, as a
    # hand-built frame leaves them, means the validator's original rules.
    #   declared_corpus_chunks  the manifest's corpus fingerprint; 0 = no corpus
    #   known_good              which captured known-goods exist: settings,
    #                           prompts, rerank
    declared_corpus_chunks: int | None = None
    known_good: dict[str, bool] | None = None

    def add(self, **kw: Any) -> EvidenceItem:
        item = EvidenceItem(**kw)
        self.items.append(item)
        return item

    @property
    def ids(self) -> set[str]:
        return {i.eid for i in self.items}

    def by_id(self, eid: str) -> EvidenceItem | None:
        return next((i for i in self.items if i.eid == eid), None)

    def metric(self, name: str) -> float | None:
        item = next((i for i in self.items
                     if i.kind == "metric" and i.name == name), None)
        if item is None or item.value is None:
            return None
        try:
            return float(item.value)
        except (TypeError, ValueError):
            return None

    def render(self) -> str:
        return "\n".join(i.render() for i in self.items)

    def to_dict(self) -> dict[str, Any]:
        extra: dict[str, Any] = {}
        if self.declared_corpus_chunks is not None:
            extra["declared_corpus_chunks"] = self.declared_corpus_chunks
        if self.known_good is not None:
            extra["known_good"] = self.known_good
        return {
            "collected_at": self.collected_at,
            "problems": self.problems,
            **extra,
            "items": [
                {"eid": i.eid, "kind": i.kind, "name": i.name, "value": i.value,
                 "expected": i.expected, "note": i.note}
                for i in self.items
            ],
        }


def _recent_logs(container: str, tail: int = 60, keep: int = 10) -> list[str]:
    """Recent target log lines, with user content stripped.

    Read-only: it reads a log stream and never execs into the container.
    """
    # Through the adapter, not a client of our own. This opened its own
    # `docker.from_env()` until 2026-10-20, which broke `AGENTS.md` rule 14:
    # the SDK is imported in one module so the socket has one place to audit.
    # `container_logs` keeps the same contract - it returns "" rather than
    # raising, because a thin evidence frame beats a failed diagnosis.
    raw = docker_adapter.container_logs(container, tail=tail)
    if not raw:
        return []

    out: list[str] = []
    for line in raw.splitlines():
        if USER_CONTENT.search(line):
            continue           # user data never reaches the prompt
        if LOG_SIGNAL.search(line):
            out.append(line.strip()[:220])
    return out[-keep:]


# Lines that are true but say nothing: Prometheus scraping, health probes,
# Kavach's own config polling, and embedding progress bars.
LOG_NOISE = re.compile(
    r"GET /metrics|GET /healthz|/v1/admin/config|Batches:|^\s*$",
)
_ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]|\r")


def target_log_lines(container: str = "rag_backend", tail: int = 300) -> list[str]:
    """The target's recent log for the console, newest first.

    Same reader and the same USER_CONTENT filter as the RCA evidence, so a
    user's question or answer never leaves the target this way either
    (`AGENTS.md` rule 12). Unlike the evidence, every other line is kept:
    an operator reading the log wants context, not just the signal lines.
    """
    raw = docker_adapter.container_logs(container, tail=tail)
    out = []
    for line in raw.splitlines():
        line = _ANSI.sub("", line).strip()
        if USER_CONTENT.search(line) or LOG_NOISE.search(line):
            continue
        out.append(line[:300])
    out.reverse()
    return out


NO_DATA_NOTE = (
    "NO DATA. The series returned nothing, or returned NaN because the "
    "underlying histogram has no observations in the window. This is MISSING, "
    "not zero and not healthy: you may not infer a value for it, and you may "
    "not cite it as evidence of health"
)


def reading(value: float | None) -> tuple[float | None, str]:
    """One metric reading as the model should see it, plus its note.

    NaN IS MISSING DATA, AND IT MUST NOT REACH THE MODEL AS A NUMBER.
    `histogram_quantile` over a bucket with no observations returns NaN, which
    is the normal reading for a similarity or latency quantile during an
    outage: no requests happened, so there is no distribution to take a
    quantile of.

    Passing it through as `nan` cost a real misdiagnosis. On the first live F01
    run llama3.2 was shown `retrieval_top_similarity_p50 = nan` and reported
    "EV-M01 shows similarity at 0.658 which is healthy" - reciting this
    project's own documented baseline rather than reading the evidence - then
    ruled out F01 with "EV-M06 shows llm_error_ratio 0.0" when EV-M06 was 1.0,
    and diagnosed F06 at 0.9 confidence against a real endpoint outage. The
    deterministic cross-check refused it.

    A value the model cannot reason about is an invitation to supply one from
    memory, so this collapses NaN into the same `None` that a missing series
    already produced, and says so in the note.
    """
    if value is None or value != value:  # NaN is the only x != x
        return None, NO_DATA_NOTE
    return round(value, 4), ""


def fast_set_summary(r: FastVerificationResult) -> str:
    """The EV-V00 value: the verdict AND which of the three probes failed it.

    It used to read `FAIL (100% of cases)` under F02 - a slow but correct fast
    set - which reads as "every case failed". Measured 2026-11-10/11, qwen2.5:7b
    then diagnosed F02 as F06 in 5 of 5 live runs. Naming the probe that failed
    removes that misreading for every class, not just F02.
    """
    verdict = "PASS" if r.passed else "FAIL"
    time_word = "within" if r.within_budget else "OVER"
    # Said outright when the cases ran at once (ADR 0026): the time is then the
    # slowest case, and read as a serial total it would understate the latency.
    how = " with all cases asked at once" if r.parallel else ""
    return (f"{verdict}: health {'ok' if r.health_ok else 'FAIL'}, "
            f"{r.pass_rate:.0%} of cases passed, "
            f"took {r.total_s:.0f}s{how}, {time_word} the {r.budget_s}s budget")


def collect(
    client: TargetClient,
    prometheus_url: str,
    promql: Callable[[str, str], float | None],
    fast_result: FastVerificationResult,
    baseline_rerank_threshold: float | None = None,
    backend_container: str = "rag_backend",
    include_logs: bool = True,
    baseline_settings: dict[str, Any] | None = None,
    baseline_config_hash: str = "",
    baseline_prompt_files: dict[str, Any] | None = None,
    prompts_restorable: bool | None = None,
    project: str = "",
    spec: EvidenceContract | None = None,
    declared_services: list[str] | None = None,
    declared_corpus_chunks: int | None = None,
) -> EvidenceFrame:
    """Build the frame from the live system.

    `baseline_settings` and `baseline_config_hash` are what the capture on disk
    recorded. Without them the frame shows a live setting with NOTHING to
    compare it against, and `F08` - a class defined entirely by "this value
    differs from the captured known-good" - becomes undiagnosable from the
    evidence however the prompt is worded.

    That is not hypothetical. Measured 2026-10-16, the RCA layer returned `F01`
    in 10 of 10 runs against a real `F08`: the frame showed it `max_tokens = 2`
    and carried a baseline for the rerank threshold alone, so the one fact that
    identifies the fault was absent. Blaming the model for that would have been
    the same error as blaming it for proposing "none" when
    `switch_llm_endpoint` was missing from its output vocabulary.

    The comparison goes in each item's `expected` field rather than as extra
    `EV-` entries, because the frame has a ~768-token budget and doubling the
    config section to carry its own baseline would crowd out the logs.
    """
    frame = EvidenceFrame(
        collected_at=datetime.now(UTC).isoformat(timespec="seconds"),
        declared_corpus_chunks=declared_corpus_chunks,
        known_good={"settings": bool(baseline_settings),
                    # Check 9 asks "can this be rolled back?", which needs the
                    # captured text, not just its digests. None: callers that
                    # do not say keep the old meaning.
                    "prompts": (bool(baseline_prompt_files) if prompts_restorable is None
                                else prompts_restorable),
                    "rerank": baseline_rerank_threshold is not None},
    )
    # `spec` is the target's declared frame (ADR 0038). None is simple-rag's,
    # and every default below is the text that frame always carried.
    retrieval = spec.retrieval if spec else True
    expectations = spec.metrics if spec else HEALTHY_EXPECTATION
    metric_names = list(spec.metrics) if spec else list(METRIC_QUERIES)
    unknown = [n for n in metric_names if n not in METRIC_QUERIES]
    if unknown:
        frame.problems.append(f"manifest names metrics Kavach cannot query: {unknown}")
        metric_names = [n for n in metric_names if n in METRIC_QUERIES]

    # --- service identity, FIRST.
    # Without this the frame never names a service, so the model has to invent
    # one. A real run produced service="RAG", which validation correctly
    # rejected - but the gap was here, not in the model.
    frame.add(
        eid="EV-S01", kind="service", name="application_service",
        value=spec.application_service if spec else "backend",
        note=spec.application_note if spec else
             "the FastAPI service that serves /v1/chat and owns retrieval; "
             "use this exact name when the fault is in the application",
    )
    frame.add(
        eid="EV-S02", kind="service", name="declared_services",
        value=(", ".join(declared_services) if spec and declared_services
               else "backend, db, frontend, toxiproxy, prometheus"),
        note="the only valid values for the service field",
    )

    # --- metrics
    for n, name in enumerate(metric_names, start=1):
        # `scope` returns `expr` byte-identical when `project` is empty, which
        # is the default. The evidence IDs are positional, so note that
        # scoping changes the VALUES a frame reports and never the ids.
        value, note = reading(promql(prometheus_url, scope(project, METRIC_QUERIES[name])))
        frame.add(
            eid=f"EV-M{n:02d}", kind="metric", name=name, value=value,
            expected=expectations.get(name, ""), note=note,
        )

    # --- current configuration
    try:
        cfg = client.config()
        settings = cfg.get("settings", {})
        base = baseline_settings or {}
        config_keys = (spec.config_keys if spec else
                       ["rerank_threshold", "llm_model", "llm_base_url",
                        "max_tokens", "chaos_enabled", "llm_timeout_s"])
        for n, key in enumerate(config_keys, start=1):
            live = settings.get(key)
            # The captured known-good sits in `expected`, so every config line
            # carries its own comparison and a drifted setting is visible
            # without the model having to remember a baseline from elsewhere.
            if key in base:
                want = base[key]
                expected = (f"baseline {want!r}"
                            + ("" if live == want else "  <-- DIFFERS"))
            else:
                expected = "no baseline captured for this key"
            frame.add(eid=f"EV-C{n:02d}", kind="config", name=key,
                      value=live, expected=expected)
        live_hash = cfg.get("config_hash")
        # EV-C07 and EV-C08 are FIXED ids: the RCA prompt names EV-C08. A
        # target with fewer than six keys leaves a gap; the manifest allows six.
        frame.add(eid="EV-C07", kind="config", name="config_hash",
                  value=live_hash,
                  expected=(f"baseline {baseline_config_hash!r}"
                            + ("" if live_hash == baseline_config_hash
                               else "  <-- DIFFERS")
                            if baseline_config_hash
                            else "no baseline config_hash captured"))
        # EV-C08 carried a live value and NO expectation until F07 was
        # built, which is the same hole that made F08 undiagnosable: a model
        # shown `answer.txt = 4f2a...` with nothing to compare it against
        # cannot identify a class defined entirely by that comparison. The
        # changed filenames are named explicitly rather than left for the
        # model to diff two hex strings by eye.
        pv = dict((cfg.get("prompt_version") or {}).get("files") or {})
        base_pv = baseline_prompt_files or {}
        if base_pv:
            moved = sorted(n for n, d in pv.items()
                           if n in base_pv and base_pv[n] != d)
            expected = (f"baseline {base_pv!r}"
                        + (f"  <-- DIFFERS: {moved}" if moved else ""))
        else:
            expected = "no baseline prompt digests captured"
        frame.add(eid="EV-C08", kind="config", name="prompt_file_hashes",
                  value=pv, expected=expected)
    except TargetError as exc:
        frame.problems.append(f"could not read target config: {exc}")

    # --- the known-good value. Without it there is nothing to roll back TO.
    # Only where there is retrieval: with none there is no rerank threshold.
    if retrieval:
        frame.add(
            eid="EV-B01", kind="baseline", name="baseline_rerank_threshold",
            value=baseline_rerank_threshold,
            note="captured known-good value; the repair restores this exact number",
        )

    # --- fast verification: the user-visible symptom
    frame.add(eid="EV-V00", kind="verification", name="fast_set_overall",
              value=fast_set_summary(fast_result),
              expected=f"PASS: health ok, 100% of cases passed, "
                       f"within the {fast_result.budget_s}s budget")
    for n, c in enumerate(fast_result.cases, start=1):
        frame.add(
            eid=f"EV-V{n:02d}", kind="verification", name=f"fast_case_{c.case_id}",
            value=f"{'PASS' if c.passed else 'FAIL'} "
                  f"keyword={c.keyword_present} non_refusal={c.non_refusal} "
                  f"grounded={c.sources_block} {c.latency_s:.1f}s",
            expected=(spec.fast_case_expected if spec else
                      "PASS with keyword present, non-refusal, and a Sources block"),
            note=(spec.fast_case_note if spec else
                  "grounded=False means the answer carried no retrieved context"),
        )

    # --- health
    frame.add(eid="EV-H01", kind="health", name="healthz",
              value=("ok" if fast_result.health_ok else "unhealthy")
                    + (f" ({fast_result.health_detail})" if fast_result.health_detail else ""),
              expected=(spec.health_expected if spec
                        else "ok with database and ollama both ok"))

    # --- recent logs, user content removed
    if include_logs:
        container = spec.log_container if spec else backend_container
        for n, line in enumerate(_recent_logs(container), start=1):
            frame.add(eid=f"EV-L{n:02d}", kind="log", name="backend_log", value=line)

    return frame
