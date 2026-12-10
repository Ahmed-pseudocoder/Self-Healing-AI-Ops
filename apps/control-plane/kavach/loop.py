"""The dumb closed loop — one fault, no intelligence.

    detect -> known-fault lookup -> prepare action -> execute -> verify
           -> resolved, or escalated

No LLM, no LangGraph, no decision model, no allow-list engine, no sandbox. The
plan step is a literal dict. That is deliberate: closing the loop cheaply
proves the mechanism, and it is also the non-LLM baseline that P4's RCA engine
has to beat on the same injections.

It lives here rather than in `graph/` because `graph/` is reserved for the
LangGraph implementation in P4, and putting a hand-rolled orchestrator there
would misrepresent what it is.

THE ONE RULE THIS FILE EXISTS TO ENFORCE
An incident is only `RESOLVED` if verification passed AND the corpus fingerprint
is unchanged. Anything else escalates. A loop that reports success on a failed
verification is a false-healing machine, which is the single worst outcome in
the whole design.
"""

from __future__ import annotations

import contextlib
import time
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass, field, fields
from datetime import UTC, datetime
from enum import StrEnum
from pathlib import Path
from typing import Any

from kavach.audit.log import AuditLog
from kavach.detection import base as det
from kavach.detection import catalogue as detector_catalogue  # noqa: F401
from kavach.executor import catalogue  # noqa: F401 - registers the catalogue
from kavach.executor.base import Action, ActionError, registry
from kavach.executor.undo_stack import UndoStack
from kavach.rca.engine import RcaResult
from kavach.safety.engine import (
    ActionRequest,
    Decision,
    ProjectPolicy,
    SafetyEngine,
    Verdict,
)
from kavach.safety.writer_lock import LockBusyError, writer_lock
from kavach.target import TargetClient
from kavach.verification import fast

# The RCA stage the loop may be given: a callable taking the fast-verification
# result, the deterministic detection and the known-good baseline, and
# returning a diagnosis that has already been through validation.
#
# A plain Callable rather than a Protocol: the loop only ever calls it
# positionally, and a Protocol here would match on parameter NAMES, which makes
# every caller and test fixture restate them for no benefit.
RcaStage = Callable[
    [fast.FastVerificationResult, det.Detection, float | None], RcaResult
]

# How long detection waits before its one second read (ADR 0033): the 15s
# `scrape_interval` in infra/prometheus.yml, plus 5s for the scrape itself to
# land. Tests set it to 0.
SECOND_READ_AFTER_S = 20.0

# An OPTIONAL progress sink: (stage, status, message). Added in P4 so the
# console can watch a run while it happens, because `run_once` is synchronous
# and otherwise reveals nothing until it returns.
#
# It is strictly a notification. Nothing in this module reads a return value,
# no branch depends on it, and `None` - the default - leaves the P2/P3 loop
# byte-identical. A callback that raises would take the healing path down with
# it, so every call site goes through `_notify`, which swallows.
LoopEvent = Callable[[str, str, str], None]

STAGES: tuple[str, ...] = (
    "detect", "evidence", "diagnose", "validate",
    "plan", "repair", "verify", "resolve",
)


def _notify(sink: LoopEvent | None, stage: str, status: str, message: str) -> None:
    """Fire one progress event. A broken sink must never break a heal.

    The suppression is deliberately total: observation is not the job, and a
    console that has gone away must not take an in-flight repair with it.
    """
    if sink is None:
        return
    with contextlib.suppress(Exception):
        sink(stage, status, message)


class IncidentStatus(StrEnum):
    # A run in progress that has not found anything yet. Until 2026-11-19
    # this was DETECTED, so every healthy check read "Detected" while it ran
    # (ADR 0030 amendment).
    RUNNING = "RUNNING"
    # Detection named a fault; diagnosis and validation have not finished.
    DETECTED = "DETECTED"
    NO_FAULT = "NO_FAULT"
    HEALING = "HEALING"
    # The gate permitted the action but not unattended: SIMULATION, APPROVAL,
    # a HIGH tier, or a sandbox requirement. A plan exists and nothing was
    # written, which is a different outcome from both success and escalation.
    AWAITING = "AWAITING_APPROVAL"
    # A human approved the plan and the fix runs as a NEW incident, named in
    # `outcome`. Set by `runner.approve()`, never by `run_once`. Without it the
    # approved incident read AWAITING_APPROVAL forever and kept offering an
    # Approve button that could only fail.
    APPROVED = "APPROVED"
    RESOLVED = "RESOLVED"
    ESCALATED = "ESCALATED"


# The incident lifecycle, whole (ADR 0030). Every status change goes through
# `transition()`, which refuses anything not listed here. Before, the status was
# set in 19 places across the loop, the runner and the startup settle, and
# nothing said which moves were legal. NO_FAULT, RESOLVED, ESCALATED and
# APPROVED are final: an APPROVED incident's fix runs as a NEW incident.
#
# RUNNING is a run that has found nothing yet; DETECTED means detection
# named a fault (ADR 0030 amendment). The bench waits only for final
# statuses, so neither changes what it waits on.
MOVES: dict[IncidentStatus, frozenset[IncidentStatus]] = {
    IncidentStatus.RUNNING: frozenset({IncidentStatus.NO_FAULT,
                                       IncidentStatus.ESCALATED,
                                       IncidentStatus.DETECTED}),
    IncidentStatus.DETECTED: frozenset({IncidentStatus.ESCALATED,
                                        IncidentStatus.HEALING}),
    IncidentStatus.HEALING: frozenset({IncidentStatus.AWAITING,
                                       IncidentStatus.RESOLVED,
                                       IncidentStatus.ESCALATED}),
    IncidentStatus.AWAITING: frozenset({IncidentStatus.APPROVED,
                                        IncidentStatus.ESCALATED}),
}


class IllegalTransitionError(RuntimeError):
    """A status change the lifecycle does not allow: a bug, never a choice."""


def legal(frm: IncidentStatus | str, to: IncidentStatus) -> bool:
    """Whether `frm -> to` is a move the lifecycle allows. Takes a stored
    string too, for the startup settle, which works on database rows."""
    try:
        current = IncidentStatus(str(frm))
    except ValueError:
        return False
    return to in MOVES.get(current, frozenset())


def transition(inc: Incident, to: IncidentStatus) -> None:
    """Move `inc` to `to`, or raise and leave it as it was."""
    if not legal(inc.status, to):
        raise IllegalTransitionError(f"{inc.incident_id}: {inc.status} -> {to} "
                                f"is not a legal move")
    inc.status = to  # lifecycle-ok: the one place a status is set


# The plan step. A literal mapping from fault class to repair, with no reasoning
# involved. P4 replaces the lookup, not the executor.
def declared_specs(faults: list[str] | None) -> list[det.DetectorSpec]:
    """The detectors for the classes the target declares (ADR 0035 4(c)).

    `None`, the default and simple-rag's case, is every registered detector,
    in registration order, unchanged. An undeclared class is never claimed.
    """
    return [s for s in det.registry.specs()
            if faults is None or s.fault_class in faults]


def known_faults() -> dict[str, str]:
    """Fault class -> repair action, asked of the detector registry.

    This used to be a module-level dict literal naming one RAG fault and one
    RAG repair, which is what made the generic orchestrator a RAG orchestrator
    (`ARCHITECTURE.md` §1.4). It is now derived, so adding a fault class is a
    line in `detection/catalogue.py` and nothing here changes.
    """
    return det.registry.known_faults()


@dataclass
class Incident:
    incident_id: str
    project: str
    detected_at: str = ""
    resolved_at: str = ""
    status: IncidentStatus = IncidentStatus.RUNNING
    fault_class: str | None = None
    fault_name: str | None = None
    service: str | None = None
    detection: dict[str, Any] = field(default_factory=dict)
    diagnosed_by: str = ""            # "deterministic" | "llm_rca"
    rca: dict[str, Any] = field(default_factory=dict)
    planned_action: str | None = None
    decision: dict[str, Any] = field(default_factory=dict)
    action: dict[str, Any] = field(default_factory=dict)
    unwind: dict[str, Any] = field(default_factory=dict)
    verification: dict[str, Any] = field(default_factory=dict)
    corpus_before: dict[str, Any] = field(default_factory=dict)
    corpus_after: dict[str, Any] = field(default_factory=dict)
    outcome: str = ""
    escalation_reason: str = ""

    @property
    def resolved(self) -> bool:
        return self.status is IncidentStatus.RESOLVED

    @property
    def app_id(self) -> str:
        return self.project

    @property
    def resolution_status(self) -> str:
        return str(self.status)

    @property
    def applied_fix(self) -> str:
        if self.action.get("executed") or self.resolved:
            return str(self.action.get("action") or self.planned_action or "")
        return ""

    def to_dict(self) -> dict[str, Any]:
        d = dict(self.__dict__)
        d["status"] = str(self.status)  # lifecycle-ok: serialisation, not a move
        d["app_id"] = self.app_id
        d["resolution_status"] = self.resolution_status
        d["applied_fix"] = self.applied_fix
        return d

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Incident:
        """The inverse of `to_dict`, for a record read back out of Postgres.

        `IncidentStore` persists `to_dict()` verbatim, so this closes the loop
        and the API's read path needs no reconstruction layer of its own: the
        same `incident_out`/`incident_summary` helpers serve a live incident
        and a restored one.

        Deliberately tolerant in one direction only. Unknown keys are dropped
        and missing ones take their dataclass default, so a record written by
        an older image still loads - `concluded_at` arrived on
        `detection` mid-bench, and a stricter reader would have 500'd on every
        row written before it. A record is never *invented*: a field that was
        not stored stays at its default rather than being inferred, which is
        the substitution ADR 0014 exists about.

        A restored incident is READ-ONLY in practice, and not by politeness:
        `approve()` and `reject()` gate on `self._awaiting`, which lives in
        memory and is never repopulated from the store. An incident that was
        awaiting approval before a restart cannot be approved after one - it
        can only be read. That is the correct behaviour, because the plan it
        was parked with was derived from a world that has since moved.
        """
        known = {f.name for f in fields(cls)}
        kwargs = {k: v for k, v in d.items() if k in known}
        stored = IncidentStatus(str(d.get("status") or "DETECTED"))
        kwargs["status"] = stored  # lifecycle-ok: deserialising, not a move
        return cls(**kwargs)

    def render(self) -> str:
        lines = [
            f"Incident {self.incident_id}  [{self.status}]",
            f"  project    {self.project}",
            f"  detected   {self.detected_at}",
        ]
        if self.fault_class:
            lines.append(f"  fault      {self.fault_class} {self.fault_name} "
                         f"on {self.service}")
        if self.diagnosed_by:
            lines.append(f"  diagnosed  {self.diagnosed_by}")
        if self.rca:
            d = self.rca.get("diagnosis") or {}
            lines.append(
                f"  rca        {d.get('fault_class')} conf={d.get('confidence')} "
                f"cited={d.get('evidence_ids')} "
                f"({self.rca.get('latency_s')}s, {self.rca.get('model')})"
            )
            lines.append(f"  validation {(self.rca.get('validation') or {}).get('outcome')}")
        if self.decision:
            lines.append(f"  permit     {self.decision.get('verdict')} "
                         f"({self.decision.get('risk_tier')}, "
                         f"{self.decision.get('mode')})")
        if self.planned_action:
            lines.append(f"  action     {self.planned_action} "
                         f"(risk {self.action.get('risk_tier', '?')})")
            lines.append(f"  inverse    {self.action.get('inverse_settings')}")
            lines.append(f"  idem key   {self.action.get('idempotency_key')}")
            lines.append(f"  cfg hash   {self.action.get('config_hash_before')} -> "
                         f"{self.action.get('config_hash_after')}")
        if self.verification:
            lines.append(f"  verified   {'PASS' if self.verification.get('passed') else 'FAIL'}"
                         f"  ({self.verification.get('pass_rate', 0):.0%} quality, "
                         f"{self.verification.get('total_s', 0)}s)")
        lines.append(f"  corpus     {self.corpus_before} -> {self.corpus_after}")
        if self.outcome:
            lines.append(f"  outcome    {self.outcome}")
        if self.escalation_reason:
            lines.append(f"  escalated  {self.escalation_reason}")
        return "\n".join(lines)


@dataclass(frozen=True)
class ApprovedPlan:
    """The plan a human read and approved. ADR 0025.

    An approval used to travel as a bare incident id, and `permit()` took any
    non-empty id as "a human said yes" to whatever the re-run reached. This is
    what the operator was actually shown, so the approval covers it and
    nothing else.
    """

    incident_id: str
    fault_class: str
    service: str
    action: str
    requested_settings: dict[str, Any]
    rca: dict[str, Any]
    diagnosed_by: str

    @classmethod
    def of(cls, inc: Incident) -> ApprovedPlan:
        return cls(
            incident_id=inc.incident_id,
            fault_class=inc.fault_class or "",
            service=inc.service or "",
            action=inc.planned_action or "",
            requested_settings=dict(inc.action.get("requested_settings") or {}),
            rca=dict(inc.rca),
            diagnosed_by=inc.diagnosed_by,
        )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def mismatch(self, fault_class: str, service: str, action: str,
                 requested_settings: dict[str, Any]) -> str:
        """Empty when the re-run reached this plan; otherwise what differs."""
        found = {"fault_class": fault_class, "service": service,
                 "action": action, "requested_settings": requested_settings}
        return "; ".join(f"{k} {getattr(self, k)!r} -> {v!r}"
                         for k, v in found.items() if getattr(self, k) != v)


def _corpus(promql: Callable[[str, str], float | None], prometheus_url: str) -> dict[str, Any]:
    return {
        "chunks": promql(prometheus_url, "ragapp_corpus_chunks"),
        "files": promql(prometheus_url, "ragapp_corpus_files"),
    }


def run_once(
    client: TargetClient,
    prometheus_url: str,
    fast_set_path: str | Path,
    promql: Callable[[str, str], float | None],
    baseline_value: float | None,
    project: str = "simple-rag",
    incident_id: str | None = None,
    rca: RcaStage | None = None,
    on_event: LoopEvent | None = None,
    safety: SafetyEngine | None = None,
    policy: ProjectPolicy | None = None,
    audit: AuditLog | None = None,
    approved: ApprovedPlan | None = None,
    repair_values: dict[str, Any] | None = None,
    baseline: dict[str, Any] | None = None,
    is_promoted: Callable[[str, str, str], bool] | None = None,
    on_resolved: Callable[[Incident], None] | None = None,
    faults: list[str] | None = None,
    application_service: str = "backend",
    llm_latency_slo_s: float | None = None,
) -> Incident:
    """One pass of detect -> heal -> verify.

    `promql` is injected so the loop can be exercised without Prometheus.

    `on_event` is OPTIONAL and observation-only (see `LoopEvent`). It changes no
    decision and no return value; omitted, this function behaves exactly as it
    did in P2/P3.

    `safety` and `policy` are the P5 gate. Supplied, every mutation passes
    `permit()` first and the mode decides whether it may run unattended.
    Omitted, the loop runs with the P2/P3 posture: one known action, invoked
    explicitly, which is what it did before the gate existed. `audit` records
    the decision and the outcome to the hash-chained log.

    `approved` is the plan a human approved (ADR 0025). It re-detects and
    re-prepares from scratch — the world may have moved — and the approval
    travels into `permit()` as evidence, not as a mode override. Everything
    except the mode and confidence gates is therefore evaluated again. If the
    detector still finds the approved fault, the diagnosis the human read is
    carried over and the LLM is not asked again. The approval reaches
    `permit()` only if the re-run rebuilt the same plan - fault, service,
    action and requested settings. Otherwise the run is judged as unapproved,
    which in APPROVAL mode parks it for a fresh approval.

    `repair_values` maps an action name to the one declared value its builder
    needs: the captured baseline threshold for `rollback_config`, the declared
    backup endpoint for `switch_llm_endpoint`. It exists because that value is
    workload configuration, not something the orchestrator can derive — and
    because a second repair made `baseline_value` alone wrong as a parameter
    name for "the thing this repair aims at". `baseline_value` remains the
    fallback so every P2/P3 caller still works unchanged.

    `baseline` is the whole newest baseline capture, handed to the detectors.
    `F08` compares the live control-interface settings against the `settings`
    snapshot in it, which is a source no metric can supply. Omitted, F08
    reports INSUFFICIENT_EVIDENCE rather than clearing a system it cannot see.

    `rca` is OPTIONAL. Omitted, this is the P2 deterministic loop unchanged -
    the reference baseline, and the fallback if RCA is unavailable. Supplied, an
    LLM diagnosis is produced and must additionally survive deterministic
    validation before the same repair runs.

    Note what RCA does NOT do: it never widens what can execute. Deterministic
    detection still has to find the fault, the plan still comes from the same
    literal dict, and the repair is still the same single action. RCA adds a
    gate and an explanation; it cannot authorise anything on its own.
    """
    inc = Incident(
        incident_id=incident_id or f"INC-{uuid.uuid4().hex[:8].upper()}",
        project=project,
        detected_at=datetime.now(UTC).isoformat(timespec="seconds"),
    )

    # Corpus fingerprint FIRST, before detection even runs, so the
    # unchanged-corpus guarantee covers the whole incident and not merely the
    # execute-to-verify window. A corpus that moved during detection would
    # otherwise slip through.
    inc.corpus_before = _corpus(promql, prometheus_url)

    # --- DETECT: metrics plus the fast set, no LLM
    _notify(on_event, "detect", "started",
            f"detection started for {project}; running the 3-case fast set "
            f"(all cases at once) and reading retrieval metrics")
    # All cases at once HERE ONLY (ADR 0026): under F02 this takes detection's
    # fast set from ~234s to ~83s. VERIFY below stays serial, because there the
    # 120s budget is a safety check on the repair and in parallel it would be
    # about 3x looser.
    pre_fast = fast.run(client, fast_set_path, parallel=True)
    # Every registered detector, not one imported by name. `run_all` returns a
    # single verdict and refuses to choose when two detectors claim at once.
    #
    # `Signals` carries the target and the baseline as well as Prometheus,
    # because F08's signal is a config comparison rather than a metric. A
    # detector given a source it does not need simply ignores it.
    signals = det.Signals(
        prometheus_url=prometheus_url,
        promql=promql,
        client=client,
        baseline=baseline or {},
        llm_latency_slo_s=llm_latency_slo_s,
    )
    specs = declared_specs(faults)
    detection = det.run_all(specs, signals, pre_fast.passed, pre_fast.pass_rate)
    # ONE SECOND READ, AND ONLY WHEN THE FIRST FOUND TOO LITTLE (ADR 0033).
    # The fast set's own calls finish as it returns, and Prometheus collects
    # them up to one scrape interval later, so the first read cannot see them.
    # It sees only older calls still inside the detectors' 2m windows. Under
    # F02, where those calls take ~85s, the previous run's calls had just left
    # the window in the night bench of 2026-11-21: a correct, approved plan was
    # refused on 0 completed generations. The wait applies only to a failing
    # fast set with too little evidence, so a run that detects at once (F07,
    # F08: ~14s) is not slowed. The same rules judge the second read; it cannot
    # turn a failing set healthy, and a second INSUFFICIENT_EVIDENCE escalates.
    first_read: dict[str, Any] | None = None
    if detection.verdict is det.Verdict.INSUFFICIENT_EVIDENCE and not pre_fast.passed:
        first_read = {"verdict": str(detection.verdict), "reasons": detection.reasons}
        _notify(on_event, "detect", "info",
                f"too little evidence on the first read; waiting "
                f"{SECOND_READ_AFTER_S:.0f}s for Prometheus to collect the fast "
                f"set's own calls, then reading once more")
        time.sleep(SECOND_READ_AFTER_S)
        detection = det.run_all(specs, signals, pre_fast.passed, pre_fast.pass_rate)
    # ADR 0038: detectors name the application role "backend", simple-rag's
    # service. Another target's manifest names its own, and permit() refuses
    # a service the manifest does not declare. The default is a no-op.
    if detection.service == "backend":
        detection.service = application_service
    inc.detection = detection.to_dict()
    inc.detection["pre_verification"] = pre_fast.to_dict()
    if first_read is not None:
        inc.detection["first_read"] = first_read
    # THE INSTANT DETECTION CONCLUDED, which nothing recorded until
    # 2026-10-19 - so MTTD, a headline metric in PRD section 10, had never
    # actually been measured.
    #
    # `detected_at` above is stamped before detection starts, and the bench
    # read its `mttd_s` after the loop reached a terminal state. That figure
    # therefore carried the fast set, the whole LLM diagnosis and the
    # permit() gate inside a number labelled "time to detect", and was then
    # compared against a < 30s target it has no relationship to. Detection is
    # the span between these two stamps and nothing else.
    inc.detection["concluded_at"] = datetime.now(UTC).isoformat(
        timespec="milliseconds")

    if detection.verdict is det.Verdict.NO_FAULT:
        _notify(on_event, "detect", "ok",
                f"no fault: fast set {pre_fast.pass_rate:.0%}, "
                f"verdict {detection.verdict}")
        transition(inc, IncidentStatus.NO_FAULT)
        inc.outcome = "no fault detected; nothing to do"
        return inc

    if detection.verdict is det.Verdict.INSUFFICIENT_EVIDENCE:
        _notify(on_event, "detect", "failed",
                "detection returned INSUFFICIENT_EVIDENCE; escalating without "
                "proposing a repair")
        transition(inc, IncidentStatus.ESCALATED)
        inc.escalation_reason = (
            "detection returned INSUFFICIENT_EVIDENCE; no repair is proposed from "
            "an undiagnosed fault: " + "; ".join(detection.reasons)
        )
        inc.outcome = "escalated without acting"
        return inc

    inc.fault_class = detection.fault_class
    inc.fault_name = detection.fault_name
    inc.service = detection.service
    transition(inc, IncidentStatus.DETECTED)
    _notify(on_event, "detect", "ok",
            f"detected {detection.fault_class} {detection.fault_name} on "
            f"{detection.service}; fast set {pre_fast.pass_rate:.0%}")

    # --- APPROVED, AND THE DETECTOR STILL AGREES: carry the diagnosis over.
    # ADR 0025. A second LLM call overturned an approved, correct diagnosis
    # 3 times in 45 runs. The validator only accepts a class the detector
    # names, so a detector that still names it IS the re-check; asking the
    # model again only adds a chance to lose the approval.
    if (approved is not None
            and approved.fault_class == detection.fault_class
            and approved.service == detection.service):
        inc.rca = dict(approved.rca)
        inc.diagnosed_by = approved.diagnosed_by
        inc.planned_action = known_faults().get(detection.fault_class or "")
        _notify(on_event, "diagnose", "ok",
                f"detection still finds {detection.fault_class} on "
                f"{detection.service}, as approved on {approved.incident_id}; "
                f"the approved diagnosis is carried over, the LLM is not asked again")

    # --- DIAGNOSE (optional): LLM RCA, gated by deterministic validation.
    # The LLM proposes; validate.py decides. A rejected diagnosis escalates
    # rather than falling back to the deterministic plan, because silently
    # ignoring a refused diagnosis would make the gate decorative.
    elif rca is not None:
        _notify(on_event, "diagnose", "started",
                "collecting evidence and requesting an LLM diagnosis")
        rca_result = rca(pre_fast, detection, baseline_value)
        if rca_result.diagnosis is not None:
            d = rca_result.diagnosis
            _notify(on_event, "diagnose", "ok",
                    f"diagnosis returned: {d.fault_class} {d.fault_name} on "
                    f"{d.service}, confidence {d.confidence:.2f} (uncalibrated), "
                    f"citing {len(d.evidence_ids)} evidence items")
        else:
            _notify(on_event, "diagnose", "failed",
                    f"no usable diagnosis: {rca_result.error or 'unparseable output'}")
        inc.rca = rca_result.to_dict()
        inc.diagnosed_by = "llm_rca"
        if audit:
            # BEFORE the rejection branch below, which returns early.
            #
            # Until 2026-10-19 the first audit row any incident wrote was
            # `permit`, so an incident the cross-check refused reached the
            # log not at all - and those are precisely the incidents this
            # project's central claim is made of. "No wrong diagnosis has
            # ever driven a repair" was evidenced by harness JSON while the
            # append-only hash-chained log, which exists to evidence exactly
            # that kind of claim, said nothing. Found when an API rebuild
            # discarded the in-memory incident records and the refusals had
            # left no other trace.
            answer = rca_result.diagnosis
            audit.append(
                "diagnose", incident_id=inc.incident_id,
                deterministic_class=detection.fault_class or "",
                model=rca_result.model or "",
                model_class=(answer.fault_class if answer else ""),
                confidence=(answer.confidence if answer else None),
                approved=bool(rca_result.approved),
                detail="; ".join(rca_result.rejection_reasons)
                       or rca_result.error or "accepted",
            )
        n_checks = len(rca_result.validation.checks) if rca_result.validation else 0
        if not rca_result.approved:
            _notify(on_event, "validate", "failed",
                    f"validation REJECTED the diagnosis ({n_checks} checks run): "
                    + ("; ".join(rca_result.rejection_reasons)
                       or rca_result.error or "no reason recorded"))
            transition(inc, IncidentStatus.ESCALATED)
            reasons = rca_result.rejection_reasons
            inc.escalation_reason = (
                "LLM diagnosis rejected by deterministic validation: "
                + ("; ".join(reasons) if reasons else rca_result.error)
            )
            inc.outcome = "escalated without acting; target left as found"
            # Complete the record even on the early return; an empty
            # corpus_after reads like a mutation when nothing happened.
            inc.corpus_after = inc.corpus_before
            return inc
        _notify(on_event, "validate", "ok",
                f"validation ACCEPTED the diagnosis; all {n_checks} deterministic "
                f"checks passed, approved action "
                f"{rca_result.approved_action!r}")
        # Use the validator's approved action, never the model's raw proposal.
        inc.planned_action = rca_result.approved_action
        if rca_result.diagnosis is not None:
            inc.fault_class = rca_result.diagnosis.fault_class
            inc.fault_name = rca_result.diagnosis.fault_name
            inc.service = rca_result.diagnosis.service
    else:
        # --- PLAN: dict lookup, no reasoning
        inc.diagnosed_by = "deterministic"
        planned = known_faults().get(detection.fault_class or "")
        if planned is None:
            _notify(on_event, "plan", "failed",
                    f"no known repair for {detection.fault_class}")
            transition(inc, IncidentStatus.ESCALATED)
            inc.escalation_reason = f"no known repair for {detection.fault_class}"
            return inc
        inc.planned_action = planned

    _notify(on_event, "plan", "ok",
            f"repair proposed: {inc.planned_action}")

    # Whichever path chose it, the action must be one the registry knows.
    # Asking the registry rather than comparing against a RAG constant is what
    # stops this orchestrator being a RAG orchestrator (ARCHITECTURE.md §1.4).
    if not inc.planned_action or not registry.knows(inc.planned_action):
        _notify(on_event, "plan", "failed",
                f"planned action {inc.planned_action!r} is not registered")
        transition(inc, IncidentStatus.ESCALATED)
        inc.escalation_reason = (
            f"planned action {inc.planned_action!r} is not registered; "
            f"known actions: {registry.names()}"
        )
        return inc

    # --- PREPARE: build the action and capture its pre-state. No writes yet.
    transition(inc, IncidentStatus.HEALING)
    _notify(on_event, "repair", "started",
            f"capturing pre-state for {inc.planned_action}")
    try:
        # The value this specific repair aims at, in order of authority:
        #   1. the detector's own `repair_target`, when only it can know -
        #      F08's rollback restores exactly the settings IT diagnosed as
        #      drifted, which nothing before detection could have resolved
        #   2. the manifest/baseline value for this action, resolved up front
        #   3. the baseline threshold, which is what every pre-P6 caller passes
        target_value: Any = detection.repair_target
        if target_value is None:
            target_value = (repair_values or {}).get(
                inc.planned_action, baseline_value
            )
        action: Action = registry.build(
            inc.planned_action, inc.incident_id, client, target_value
        )
    except ActionError as exc:
        _notify(on_event, "repair", "failed", f"action could not be prepared: {exc}")
        transition(inc, IncidentStatus.ESCALATED)
        inc.escalation_reason = f"action could not be prepared: {exc}"
        inc.outcome = "escalated; target left as found"
        return inc

    # --- GATE: permit() decides. The loop proposes, it does not authorise.
    if safety is not None and policy is not None:
        diagnosis = (inc.rca.get("diagnosis") or {}) if inc.rca else {}
        # ADR 0025: the approval covers the plan the human saw and no other.
        approved_from = approved.incident_id if approved else ""
        mismatch = approved.mismatch(
            inc.fault_class or "", inc.service or "", action.name,
            dict(action.to_dict().get("requested_settings") or {}),
        ) if approved else ""
        if mismatch:
            _notify(on_event, "gate", "info",
                    f"the plan changed since {approved_from} was approved "
                    f"({mismatch}); the approval does not cover it")
        request = ActionRequest(
            action=action.name,
            incident_id=inc.incident_id,
            service=inc.service or "",
            fault_class=inc.fault_class or "",
            params=dict(getattr(action, "target_settings", {}) or {}),
            compose_project=policy.compose_project,
            has_inverse=bool(getattr(action, "inverse_settings", None)),
            confidence=diagnosis.get("confidence"),
            diagnosis_class=str(diagnosis.get("fault_class") or ""),
            operator_approved="" if mismatch else approved_from,
            app_id=project,
            promoted_by_kb=(
                bool(is_promoted(project, inc.fault_class or "", action.name))
                if is_promoted is not None
                else False
            ),
        )
        decision: Decision = safety.permit(request, policy)
        inc.decision = decision.to_dict()
        if audit:
            # `approved_from` ties this decision to the incident a human
            # approved, and is recorded even when empty.
            #
            # ADDED 2026-11-06, after scoring this system against the
            # auditability dimensions in arXiv 2604.05485. `approve()`
            # re-detects rather than replaying, so the approved incident and
            # the executing one have DIFFERENT ids: the log showed
            # `approved INC-101822` by `operator`, then `permit`,
            # `execute_start`, `execute_done` and `resolved` on INC-101902 by
            # `kavach`, with nothing connecting them but being adjacent in
            # time. That is the paper's named failure for responsibility
            # attribution - a chain that breaks where an action is not linked
            # to its source - and it would have been genuinely ambiguous had
            # two approvals ever interleaved.
            #
            # Empty is written rather than omitted, because "this run was not
            # under an approval" is a fact an auditor needs stated, not
            # inferred from a missing key.
            audit.append("permit", incident_id=inc.incident_id,
                         approved_from=approved_from,
                         approval_mismatch=mismatch,
                         **decision.to_dict())

        if decision.denied:
            _notify(on_event, "gate", "failed",
                    f"permit DENIED {action.name}: {'; '.join(decision.reasons)}")
            transition(inc, IncidentStatus.ESCALATED)
            inc.escalation_reason = (
                f"denied by the safety engine: {'; '.join(decision.reasons)}"
            )
            inc.outcome = "escalated without acting; target left as found"
            inc.corpus_after = inc.corpus_before
            return inc

        # A sandbox verdict whose sandbox has ALREADY run and passed.
        #
        # `permit()` returns REQUIRE_SANDBOX to mean "this may not go to
        # production until a clone has agreed". For `apply_patch` the clone
        # ran during `prepare()`, because `ARCHITECTURE.md` §6.2.1
        # constraint 4 makes a sandbox result a precondition of the proposal
        # rather than a later step - no human should be asked to approve an
        # untested diff. So by the time the verdict is read, the condition
        # it names is already satisfied, and stopping here would mean a
        # patch could never reach production however many times it passed.
        #
        # Asked of the ACTION, not of its name. An action that ran no
        # sandbox has no `sandbox_passed`, reads as None, and falls through
        # to the await below exactly as before - which is every MEDIUM
        # action in AUTONOMOUS, so this adds no path for them.
        #
        # For HIGH this is reachable only after a human approval, because
        # an unapproved HIGH action returns REQUIRE_APPROVAL in every mode
        # including AUTONOMOUS (`safety/engine.py`). Approval plus a passing
        # clone, and nothing less, is what writes a generated patch.
        if (decision.verdict is Verdict.REQUIRE_SANDBOX
                and getattr(action, "sandbox_passed", None) is True):
            _notify(on_event, "gate", "ok",
                    f"{action.name} passed its sandbox before the gate saw "
                    f"it; promoting to production")
        elif decision.verdict is not Verdict.ALLOW_AUTO:
            # SIMULATION, APPROVAL, a HIGH tier, a below-threshold confidence,
            # or a MEDIUM action needing the sandbox. All of them stop here:
            # the plan and its dry-run diff are the output, and nothing is
            # written. This is what makes SIMULATION the safe default rather
            # than a label (docs/decisions/0006).
            _notify(on_event, "gate", "ok",
                    f"permit returned {decision.verdict} for {action.name}; "
                    f"no write performed")
            transition(inc, IncidentStatus.AWAITING)
            proposal = action.to_dict()
            inc.outcome = (
                f"{decision.verdict}: planned {action.name} "
                f"{proposal.get('inverse_settings', {})} -> "
                f"{proposal.get('requested_settings', {})}, not executed"
            )
            if mismatch:
                inc.outcome = (f"the plan changed since {approved_from} was "
                               f"approved ({mismatch}); " + inc.outcome)
            inc.action = action.to_dict()
            inc.corpus_after = inc.corpus_before
            return inc

        _notify(on_event, "gate", "ok",
                f"permit ALLOW_AUTO for {action.name} "
                f"({decision.risk_tier}, {policy.mode})")

    # --- EXECUTE: one writer, inverse on the stack BEFORE the mutation.
    stack = UndoStack(inc.incident_id)
    lock_project = policy.name if policy else project
    try:
        with writer_lock.hold(lock_project, inc.incident_id):
            stack.push(action)
            if audit:
                # The payload ALREADY carries incident_id and action - the
                # protocol calls to_dict() "the audit record", so it is the
                # whole row. Naming them again collided on both keys and raised
                # TypeError, and it went unnoticed because nothing reached this
                # line until permit() first returned ALLOW_AUTO.
                audit.append("execute_start", **action.to_dict())
            action.execute(client)
    except LockBusyError as exc:
        _notify(on_event, "repair", "failed", str(exc))
        transition(inc, IncidentStatus.ESCALATED)
        inc.escalation_reason = str(exc)
        inc.outcome = "escalated without acting; another writer holds the target"
        inc.corpus_after = inc.corpus_before
        return inc
    except ActionError as exc:
        _notify(on_event, "repair", "failed", f"action failed: {exc}")
        transition(inc, IncidentStatus.ESCALATED)
        inc.escalation_reason = f"action failed: {exc}"
        inc.outcome = "escalated; target left as found"
        return inc

    if safety is not None:
        safety.record_execution(
            ActionRequest(action=action.name, incident_id=inc.incident_id,
                          service=inc.service or "",
                          fault_class=inc.fault_class or "",
                          app_id=project)
        )
    inc.action = action.to_dict()
    if audit:
        audit.append("execute_done", **action.to_dict())
    _notify(on_event, "repair", "ok",
            f"{action.name} executed; inverse recorded and on the undo stack")

    # --- VERIFY: the approved fast path only. Never the 40-case evaluator.
    _notify(on_event, "verify", "started",
            "verification started: health probe and the 3 fast-set cases")
    post_fast = fast.run(client, fast_set_path)
    inc.verification = post_fast.to_dict()
    inc.corpus_after = _corpus(promql, prometheus_url)

    applied_ok, applied_detail = action.verify_applied(client)
    scope_ok, scope_detail = action.unchanged_elsewhere(client)
    inc.verification["repair_applied"] = {"ok": applied_ok, "detail": applied_detail}
    inc.verification["scope_respected"] = {"ok": scope_ok, "detail": scope_detail}

    corpus_ok = inc.corpus_before == inc.corpus_after

    problems: list[str] = []
    if not post_fast.passed:
        problems.append("fast verification did not pass after the repair")
    if not applied_ok:
        problems.append(applied_detail)
    if not scope_ok:
        problems.append(scope_detail)
    if not corpus_ok:
        problems.append(
            f"corpus fingerprint changed: {inc.corpus_before} -> {inc.corpus_after}"
        )

    if problems:
        _notify(on_event, "verify", "failed", "; ".join(problems))
        # The repair ran and did not work, so the undo stack unwinds in reverse
        # and every inverse is VERIFIED against its pre-state witness. Applying
        # an inverse is not the same as the prior state being back, and
        # reporting a clean rollback over a target left in a third state would
        # be worse than not rolling back at all.
        _notify(on_event, "rollback", "started",
                f"verification failed; unwinding {stack.depth} action(s)")
        report = stack.unwind(client)
        inc.unwind = report.to_dict()
        if audit:
            audit.append("unwind", incident_id=inc.incident_id, **report.to_dict())
        _notify(on_event, "rollback", "ok" if report.clean else "failed",
                f"unwound {report.restored}/{report.attempted}, "
                f"verified against the pre-state witness"
                + ("" if report.clean else f"; FAILURES: {'; '.join(report.failures)}"))

        transition(inc, IncidentStatus.ESCALATED)
        inc.escalation_reason = "; ".join(problems)
        inc.outcome = (
            "NOT resolved - repair executed, verification failed, prior state "
            + ("restored and verified" if report.clean
               else "NOT fully restored: " + "; ".join(report.failures))
        )
        return inc

    _notify(on_event, "verify", "ok",
            f"verification passed: health ok, fast set {post_fast.pass_rate:.0%} "
            f"in {post_fast.total_s:.1f}s, repair applied, scope respected, "
            f"corpus unchanged")
    transition(inc, IncidentStatus.RESOLVED)
    inc.resolved_at = datetime.now(UTC).isoformat(timespec="seconds")
    if audit:
        audit.append("resolved", incident_id=inc.incident_id,
                     action=action.name, verification=inc.verification)
    record = action.to_dict()
    requested = record.get("requested_settings") or {}
    inverse = record.get("inverse_settings") or {}
    inc.outcome = (
        f"resolved: {action.name} applied {inverse} -> {requested}"
        if requested else f"resolved: {action.name} applied"
    )
    if on_resolved is not None:
        with contextlib.suppress(Exception):
            on_resolved(inc)
    return inc
