"""Drives the existing loop for the console, and remembers what it did.

This module adds no healing logic. It calls `loop.run_once` exactly as the
harnesses do, hands it an `on_event` sink so the console can watch, and keeps
the returned incidents in memory so the history table has rows.

THREE THINGS IT ENFORCES

1. **Single flight.** One loop at a time, process-wide. Two concurrent runs
   would both read a pre-state and both write a config, and the second
   inverse would point at the first run's faulty value. The real writer lock
   is P6 (`ARCHITECTURE.md` §6.0); this is the narrow version that keeps the
   console from being the thing that breaks the guarantee.

2. **Operator-triggered only.** There is no timer. A background tick that
   healed unattended would need the mode gate, and `permit()` does not exist
   until P6 - see the amendment on `docs/decisions/0006`. A run happens
   because somebody asked for one.

3. **A real baseline or nothing.** The rollback target comes from the newest
   baseline capture on disk, the same artifact `make onboard` writes. With no
   capture, the run is refused rather than run against a guessed threshold -
   the same stance `ConfigRollback.prepare()` takes.

In-memory storage is what P4 was scoped to: `Incident` is a dataclass and
there is no database yet. Restarting the control plane loses history, which is
honest and is why the harness still writes JSON artifacts.
"""

from __future__ import annotations

import asyncio
import json
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import structlog

from kavach import loop, telemetry
from kavach.api.events import bus
from kavach.audit.log import AuditLog
from kavach.config import Mode, Settings
from kavach.db.store import IncidentStore
from kavach.detection import base as det
from kavach.executor import catalogue  # noqa: F401 - registers the catalogue
from kavach.executor.base import registry
from kavach.executor.prompt_rollback import DEFAULT_PATTERN
from kavach.knowledge.baselines import AdaptiveBaselineTracker
from kavach.knowledge.store import KnowledgeBaseStore, Runbook
from kavach.llm import providers
from kavach.onboarding.baseline import _promql
from kavach.onboarding.manifest import Manifest, load
from kavach.rca import evidence as ev
from kavach.rca.engine import PROMPT_PATH, diagnose
from kavach.safety.engine import ProjectPolicy, SafetyEngine
from kavach.target import TargetClient, TargetEndpoints
from kavach.verification import fast

logger = structlog.get_logger(__name__)

# Enough for a demo and a rehearsal; this is not a knowledge base (that is P7).
HISTORY_MAX = 50

# Strictest first. A restart may bring a mode back only in this direction.
MODE_ORDER: tuple[Mode, ...] = ("SIMULATION", "APPROVAL", "AUTONOMOUS")


def hypotheses_from(inc: loop.Incident) -> list[dict[str, Any]]:
    """The RCA's chosen fault and the faults it ruled out, as `hypotheses` rows.

    The table was built for the unknown-failure flow (`PRD.md` §8.4), which is
    not implemented, so nothing wrote to it. Every LLM diagnosis already ranks
    candidates, though: one chosen, the rest ruled out with a reason (FR-10).
    Stored as rows, "how often was F06 ruled out, and why" is a query rather
    than a scan of every incident's JSON. `tested` means the chosen repair was
    actually applied and verified; a ruled-out class is never tested.
    """
    rca = inc.rca or {}
    diagnosis = rca.get("diagnosis") or {}
    if not diagnosis.get("fault_class"):
        return []          # no RCA, or one that named no class
    verdict = "accepted by validation" if rca.get("approved") else "rejected by validation"
    rows: list[dict[str, Any]] = [{
        "rank": 1,
        "description": (f"{diagnosis['fault_class']} {diagnosis.get('fault_name', '')} "
                        f"on {diagnosis.get('service', '')}"),
        "confidence": float(diagnosis.get("confidence") or 0.0),
        "evidence_ids": list(diagnosis.get("evidence_ids") or []),
        "tested": bool(inc.verification),
        "outcome": f"{verdict}; incident {inc.status}",
    }]
    for rank, alt in enumerate(diagnosis.get("rejected_alternatives") or [], start=2):
        rows.append({
            "rank": rank,
            "description": f"{alt.get('fault_class')}: {alt.get('reason')}",
            "confidence": 0.0,
            "evidence_ids": [],
            "tested": False,
            "outcome": "ruled out by the model",
        })
    return rows


def log_run_end(inc: loop.Incident) -> None:
    """One line per finished run on the Logs page. Before, that page logged
    only failures and startup, so a busy healthy day looked like a dead one.
    An escalation is a warning: it is the case an operator should look at."""
    level = logger.warning if inc.status is loop.IncidentStatus.ESCALATED else logger.info
    level("run finished", incident_id=inc.incident_id, status=str(inc.status),
          fault_class=inc.fault_class or None,
          outcome=inc.outcome or inc.escalation_reason or None)


def parked_plan_of(record: dict[str, Any]) -> loop.ApprovedPlan | None:
    """The plan a stored parked incident was waiting on, or None if the row
    does not hold all of it. `ApprovedPlan.of` reads only persisted fields."""
    plan = loop.ApprovedPlan.of(loop.Incident.from_dict(record))
    if not (plan.fault_class and plan.service and plan.action):
        return None
    return plan


def _settle_to(record: dict[str, Any], to: loop.IncidentStatus) -> None:
    """The startup settle's status write, on a stored row: checked against
    the same lifecycle table as every other move (ADR 0030)."""
    if not loop.legal(record.get("status", ""), to):
        raise loop.IllegalTransitionError(
            f"{record.get('incident_id')}: {record.get('status')} -> {to} is not a legal move")
    record["status"] = str(to)  # lifecycle-ok: checked by legal() above


def new_incident_id(now: datetime) -> str:
    """`INC-YYYYMMDD-HHMMSS`, in UTC.

    It was `INC-HHMMSS`, which repeats every day, and the store upserts on
    the ID: a run at the same second of a later day overwrote the earlier
    incident's row. Found 2026-11-13 with one ID already reused in the audit
    log. One run at a time means one ID per second is enough.
    """
    return f"INC-{now.strftime('%Y%m%d-%H%M%S')}"


def _when(value: Any) -> datetime:
    """An ISO time, or the earliest time if there is none to read."""
    try:
        at = datetime.fromisoformat(str(value))
    except ValueError:
        return datetime.min.replace(tzinfo=UTC)
    return at if at.tzinfo else at.replace(tzinfo=UTC)


class LoopBusyError(RuntimeError):
    """A run is already in flight."""


class NoBaselineError(RuntimeError):
    """No captured known-good value, so there is nothing to roll back to."""


class NotAwaitingError(RuntimeError):
    """The incident is not waiting for a human."""


class IncidentNotFoundError(KeyError):
    """No incident with that ID exists."""


def policy_from_manifest(m: Manifest, mode_override: Mode | None = None) -> ProjectPolicy:
    """The manifest IS the safety posture. `permit()` reads nothing else.

    A mode set from the console overrides the file for this process, because an
    operator flipping to AUTONOMOUS on stage should not require a file edit and
    a restart. The manifest stays the durable default; the override is explicit
    and visible in every decision record.
    """
    return ProjectPolicy(
        name=m.project.name,
        compose_project=m.project.compose_project,
        services=frozenset(m.services),
        allowed_actions=frozenset(m.allowed_actions),
        denied_mutations=frozenset(m.denied_mutations),
        mode=mode_override or m.mode,
        confidence_threshold=m.confidence_threshold,
    )


def newest_baseline_doc(baselines: Path, project: str,
                        need_rerank: bool = True) -> tuple[dict[str, Any], str]:
    """The most recent usable capture, whole, and its filename.

    "Usable" means two things, and the second was missing until 2026-11-03.

    It records a `rerank_threshold`, which is the one field the F06 rollback
    cannot be built without. The whole document is returned because F08 needs
    its `settings` snapshot, and reading the file twice to get two fields out
    of it would let the two reads disagree.

    AND it was captured from a healthy system. `baseline.py` computes
    `healthy` as "the fast set passed, no SLO breached, and the corpus did not
    move during the capture", and REFUSES to save a capture that fails it -
    its own docstring says so: *"A baseline captured while a fault is present
    would make the fault look normal forever after."* But that refusal is
    overridable with `--force`, and this reader did not re-check, so a forced
    capture would be selected simply for being newest. The rollback target for
    F06, F07 and F08 would then be values measured while the system was
    broken, and every repair would restore the fault.

    Four `healthy: false` captures are committed under `harness/baselines/`,
    so this is not hypothetical - they are old enough to predate the refusal,
    and today the newest capture is healthy, so adding this filter selects
    exactly the same file it did before. `test_baseline_selection.py` pins
    both halves: that the current choice is unchanged, and that an unhealthy
    newer capture is skipped.
    """
    if not baselines.is_dir():
        return {}, ""
    # Newest first: the filenames carry a sortable UTC timestamp.
    for path in sorted(baselines.glob(f"baseline-{project}-*.json"), reverse=True):
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(doc, dict):
            continue
        # Absent `healthy` is treated as unusable rather than assumed good:
        # a capture that does not say is a capture written by something that
        # did not measure it.
        if doc.get("healthy") is not True:
            continue
        # ADR 0038: only a target with retrieval has a threshold to require.
        if not need_rerank or isinstance(doc.get("rerank_threshold"), int | float):
            return doc, path.name
    return {}, ""


def newest_baseline(baselines: Path, project: str) -> tuple[float | None, str]:
    """The rerank_threshold from the most recent capture, and its filename."""
    doc, name = newest_baseline_doc(baselines, project)
    value = doc.get("rerank_threshold")
    if isinstance(value, int | float):
        return float(value), name
    return None, ""


class LoopRunner:
    """Owns the incident history and the one-at-a-time run slot."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._incidents: dict[str, loop.Incident] = {}
        self._order: list[str] = []
        self._lock = threading.Lock()
        self._running: str = ""

        self.safety = SafetyEngine(registry)
        self.audit = AuditLog(settings.root() / "harness" / "audit" / "kavach.jsonl")
        # NOT connected here. A constructor that opens a socket makes every
        # test that builds a runner wait on a database, which is how this
        # hung the suite the first time. `init_store()` is called from the
        # app's startup, where connecting is the point.
        self.store = IncidentStore(settings.database_url)
        self.kb = KnowledgeBaseStore(
            ollama_base_url=(
                settings.llm_base_url if settings.llm_provider == "ollama" else ""
            ),
        )
        self.baselines = AdaptiveBaselineTracker()

        # An operator's mode change for the life of this process. None means
        # "whatever the manifest says", which is the durable answer.
        self._mode_override: Mode | None = None

        # Automatic checks (ADR 0032). A restart returns to the setting, never
        # to whatever the console last chose: unattended runs start only when
        # the durable configuration or a person present says so.
        self._auto_on = bool(settings.auto_check)
        self._auto_next: datetime | None = None
        self._auto_last: dict[str, str] = {}

        # Incidents parked at the gate, with the plan a human approves. Held
        # in memory, and rebuilt from the stored incident after a restart
        # (ADR 0028 amendment): an approval re-runs the plan against the
        # target as it is then, so the plan is all it needs, and the plan is
        # made entirely of fields the incident row already stores.
        self._awaiting: dict[str, dict[str, Any]] = {}

    def init_store(self, quiet: bool = False) -> bool:
        """Connect and create tables. Safe to call twice; never raises.

        `quiet` skips the audit row on failure, for the retry loop in
        `main.lifespan`: one row per attempt every few seconds would bury the
        audit log while Postgres boots. The first failure and the eventual
        success are both recorded.
        """
        if self.store.available():
            return True
        connected = self.store.init()
        if connected or not quiet:
            self.audit.append(
                "store_init",
                available=connected,
                detail=self.store.unavailable_reason or "connected",
            )
        if connected:
            self.kb.bind_sessions(self.store._sessions)
            self.baselines.bind_sessions(self.store._sessions)
            # Incidents that ran while the store was down exist only in
            # memory. Written now, or a late connection would lose them.
            for inc in self.incidents():
                self.store.save(inc.to_dict())
        return connected

    # --- after a restart (ADR 0028) -----------------------------------------

    def recover(self) -> None:
        """Make what a restart left behind true again. Called once at startup.

        Parked plans, the run slot and the operator's mode change live in this
        process's memory. A restart loses them; before ADR 0028 the stored
        rows and the console went on claiming otherwise. Never raises: this is
        bookkeeping, and it must not stop the API from starting.
        """
        try:
            self._restore_mode(self.audit.rows())
        except Exception:
            logger.exception("startup recovery failed")
        self.settle()

    def settle(self) -> None:
        """Correct stored rows left parked or running by an earlier process.

        Separate from `recover()` because the store may connect late: Docker
        restarts every container at once, so the API can start before
        Postgres accepts connections, and the rows are settled when it does.
        Never raises.
        """
        try:
            self._settle_stored_incidents(self.audit.rows())
        except Exception:
            logger.exception("settling stored incidents failed")

    def _settle_stored_incidents(self, audit: list[dict[str, Any]]) -> None:
        """Rows that say parked or running but belong to no plan or run in this
        process are left over from the last one. The audit log says what
        happened to each."""
        stale = self.store.with_status(
            str(loop.IncidentStatus.AWAITING),
            str(loop.IncidentStatus.RUNNING),
            str(loop.IncidentStatus.DETECTED),
            str(loop.IncidentStatus.HEALING),
        )
        for record in stale:
            incident_id = str(record.get("incident_id") or "")
            # Only at startup is "this process holds nothing" guaranteed. A
            # store that connects late may meet a run or a plan of our own.
            # Anything this process holds in memory is newer than the store.
            # Without that check a late store connect could overwrite a run
            # that finished meanwhile as "never saved".
            with self._lock:
                ours = (incident_id in self._awaiting or incident_id == self._running
                        or incident_id in self._incidents)
            if ours:
                continue
            since = _when(record.get("detected_at"))
            # IDs are INC-HHMMSS and repeat across days, so an audit row only
            # counts if it is not older than this incident.
            newer = [r for r in audit if _when(r.get("at")) >= since]
            events = {r.get("event") for r in newer
                      if r.get("incident_id") == incident_id}
            # The LAST decision counts, not any: approve audits "approved"
            # before `start()`, so a failed approve leaves "approved" then
            # "approval_not_run", and a reject may follow it. Settling on any
            # "approved" recorded a fix that never ran.
            decision = next((r.get("event") for r in reversed(newer)
                             if r.get("incident_id") == incident_id
                             and r.get("event") in ("approved", "rejected",
                                                    "approval_not_run")), None)

            if record.get("status") == str(loop.IncidentStatus.AWAITING):
                if decision == "approved":
                    rerun = next((str(r.get("incident_id")) for r in newer
                                  if r.get("event") == "permit"
                                  and r.get("approved_from") == incident_id), "")
                    _settle_to(record, loop.IncidentStatus.APPROVED)
                    record["outcome"] = (
                        f"approved by the operator; the fix ran as {rerun}" if rerun
                        else "approved by the operator; the audit log does not "
                             "name the re-run")
                elif decision == "rejected":
                    # Refused, and the result never reached the store. Without
                    # this, restoring parked plans would bring it back to life.
                    reason = next((str(r.get("reason") or "") for r in newer
                                   if r.get("event") == "rejected"
                                   and r.get("incident_id") == incident_id), "")
                    _settle_to(record, loop.IncidentStatus.ESCALATED)
                    record["escalation_reason"] = f"rejected by operator: {reason}"
                    record["outcome"] = "not executed; the operator refused the plan"
                elif (plan := parked_plan_of(record)) is not None:
                    # Still true: it waits for a person. Park it again rather
                    # than lapse it; approving re-checks the target first.
                    self._awaiting[incident_id] = {  # parked-ok: row stays AWAITING
                        "plan": plan,
                        "use_rca": plan.diagnosed_by == "llm_rca",
                        "at": str(record.get("detected_at") or ""),
                    }
                    self.audit.append("approval_restored", incident_id=incident_id,
                                      plan=plan.to_dict())
                    logger.info("parked plan restored", incident_id=incident_id)
                    continue
                else:
                    _settle_to(record, loop.IncidentStatus.ESCALATED)
                    record["escalation_reason"] = (
                        "approval lapsed: the control plane restarted before anyone "
                        "decided, and the stored row does not hold the whole plan")
                    record["outcome"] = ("not executed; run the loop again if the "
                                         "fault is still there")
                    self.audit.append("approval_lapsed", incident_id=incident_id)
            else:
                # `execute_start` is audited BEFORE the write, so its absence
                # means the target was not touched.
                started = "execute_start" in events
                _settle_to(record, loop.IncidentStatus.ESCALATED)
                # Not "the control plane stopped": until 2026-11-13 a finished
                # run whose detection held a NaN was refused by Postgres and
                # stayed DETECTED too. Either way the result never reached
                # the store, and that is all this can say for sure.
                record["escalation_reason"] = (
                    "this run's final result was never saved: the control plane "
                    "stopped first, or the store refused the write")
                record["outcome"] = (
                    "a repair started and its result is unknown; check the target"
                    if started else
                    "nothing was written to the target (no execute_start in the "
                    "audit log)")
                self.audit.append("run_not_finished", incident_id=incident_id,
                                  repair_started=started)
            self.store.save(record)

    def _restore_mode(self, audit: list[dict[str, Any]]) -> None:
        """Bring back the operator's last mode if it is stricter than the file.

        A restart never loosens: SIMULATION or APPROVAL set by a person comes
        back, a mode looser than the manifest's does not, and the audit says
        which.
        """
        changes = [r for r in audit if r.get("event") == "mode_change"]
        if not changes:
            return
        last = next((m for m in MODE_ORDER if m == changes[-1].get("mode")), None)
        durable = self.manifest().mode
        if last is None or last == durable:
            return
        if MODE_ORDER.index(last) < MODE_ORDER.index(durable):
            self._mode_override = last
            self.audit.append("mode_restored", actor="kavach", mode=last,
                              manifest_mode=durable)
        else:
            self.audit.append("mode_not_restored", actor="kavach", mode=last,
                              manifest_mode=durable,
                              reason="a restart never loosens the mode")

    # --- policy -------------------------------------------------------------

    def manifest(self) -> Manifest:
        return load(Path(self.settings.target_path) / "kavach.yaml")

    @property
    def project(self) -> str:
        """The target's name from its manifest, which is what preflight and
        the baseline capture use. `settings.target_project` defaulted to
        simple-rag, so a run against Fabric read simple-rag's baseline
        (2026-12-08). The setting is only the fallback for an unreadable
        manifest, and `start()` refuses that case before acting."""
        try:
            return self.manifest().project.name
        except Exception:
            return self.settings.target_project

    def policy(self) -> ProjectPolicy:
        return policy_from_manifest(self.manifest(), self._mode_override)

    def repair_values(self) -> dict[str, Any]:
        """The one declared value each repair aims at, read from the manifest.

        `rollback_config` aims at the captured baseline on disk;
        `switch_llm_endpoint` aims at the backup endpoint the workload declares.
        Both are workload configuration, which is why neither is a constant in
        the executor: a hardcoded failover URL would be a control-plane module
        knowing a workload's network topology.
        """
        baseline_value, _ = self.baseline()
        baseline_doc = self.baseline_doc()
        values: dict[str, Any] = {"rollback_config": baseline_value}
        llm = self.manifest().llm
        backup = llm.paths.backup if llm and llm.paths else None
        # Absent rather than None: the builder's own refusal message is clearer
        # than a None arriving as if it were a declared value.
        if backup:
            values["switch_llm_endpoint"] = backup

        # `rollback_prompt` aims at the prompt text the baseline captured, in
        # the directory the manifest declares. Both halves are required and
        # neither is defaulted: without the text there is nothing to restore,
        # and without the declared directory there is nowhere to write.
        #
        # This is the channel rather than the detector's `repair_target`
        # because `loop.py` reserves that for a value only detection can know.
        # Prompt text is not that - it is on disk, here, before detection runs.
        declared = self.manifest().versioned_paths.get("prompts")
        contents = baseline_doc.get("prompt_contents") or {}
        if declared and not contents:
            # Declared but nothing captured: None reaches the builder, whose
            # refusal escalates cleanly. Absent, the loop fell back to the
            # rerank threshold, and the builder crashed calling .get on a float.
            values["rollback_prompt"] = None
        if declared and contents:
            values["rollback_prompt"] = {
                "dir": str((Path(self.settings.target_path) / declared).resolve()),
                "files": dict(contents),
            }
            # Only when declared, so simple-rag's repair values are unchanged.
            pattern = self.manifest().prompt_files
            if pattern != DEFAULT_PATTERN:
                values["rollback_prompt"]["pattern"] = pattern
        return values

    @property
    def mode(self) -> Mode:
        return self.policy().mode

    def set_mode(self, mode: Mode) -> ProjectPolicy:
        """Change the operating mode for this process.

        Audited, because moving a project to AUTONOMOUS is the single most
        consequential configuration act available and an unrecorded one is
        indistinguishable from a compromise.
        """
        previous = self.mode
        self._mode_override = mode
        self.audit.append("mode_change", actor="operator",
                          previous=str(previous), mode=str(mode))
        logger.info("mode changed", previous=str(previous), mode=str(mode))
        return self.policy()

    # --- target wiring ------------------------------------------------------

    def client(self) -> TargetClient:
        s = self.settings
        return TargetClient(
            TargetEndpoints(
                health=s.target_health_url,
                chat=s.target_chat_url,
                config=s.target_config_url,
                admin_token=s.target_admin_token,
            )
        )

    def fast_set_path(self) -> Path:
        """The 3-case set, resolved the same way preflight resolves it.

        `resolve_set` tries `<root>/<declared>` then
        `<root>/apps/control-plane/<declared>`, so one call covers both the
        host checkout and the image, where the package sits at `/app/kavach`.
        """
        # The manifest's set, as preflight and the baseline capture read it.
        # This was simple-rag's path, hardcoded, until Fabric (2026-12-08).
        declared = self.manifest().verification.fast.set
        found = fast.resolve_set(declared, self.settings.root())
        if found is None:
            raise FileNotFoundError(
                f"fast verification set {declared!r} not found under "
                f"{self.settings.root()}; set KAVACH_ROOT to the directory "
                f"holding Kavach's own files"
            )
        return found

    def baseline(self) -> tuple[float | None, str]:
        return newest_baseline(
            self.settings.baselines_dir(), self.project
        )

    def baseline_doc(self) -> dict[str, Any]:
        """The whole capture, for the detectors that compare against it."""
        doc, _ = newest_baseline_doc(
            self.settings.baselines_dir(), self.project, self._needs_rerank()
        )
        return doc

    def _needs_rerank(self) -> bool:
        """False only for a target that declares no retrieval (ADR 0038)."""
        try:
            spec = self.manifest().evidence
        except Exception:
            return True
        return spec is None or spec.retrieval

    # --- history ------------------------------------------------------------

    @property
    def running_incident_id(self) -> str:
        return self._running

    @property
    def busy(self) -> bool:
        return bool(self._running)

    def incidents(self) -> list[loop.Incident]:
        """Newest first, from memory."""
        return [self._incidents[i] for i in reversed(self._order)]

    def persisted(self, limit: int = HISTORY_MAX) -> list[dict[str, Any]]:
        """Newest first, from the database. Survives a restart."""
        return self.store.recent(limit)

    def history(self, limit: int = HISTORY_MAX) -> list[loop.Incident]:
        """Newest first, from the database, topped up from memory.

        What `GET /v1/incidents` reads. Incidents were always persisted - the
        rows, the RCA payloads, all of it - but both incident routes read the
        in-process ring, so an API restart emptied the console's history and
        `make postmortem` printed "no incidents recorded yet" with the data
        sitting in Postgres (`RESEARCH_NOTES.md` §7.2).

        MEMORY WINS ON A COLLISION, and the order matters. `_remember` writes
        to the store best-effort, so if the database is briefly unreachable
        mid-incident the memory copy is the newer one. Preferring the stored
        row would show a stale status for an incident still running.

        A store that is down degrades to exactly the old behaviour rather
        than failing: an unreachable database must never cost a read, as it
        must never stop a heal.
        """
        out: list[loop.Incident] = []
        seen: set[str] = set()
        for inc in self.incidents():          # memory, newest first
            out.append(inc)
            seen.add(inc.incident_id)
        for record in self.store.recent(limit):
            incident_id = str(record.get("incident_id") or "")
            if not incident_id or incident_id in seen:
                continue
            seen.add(incident_id)
            out.append(loop.Incident.from_dict(record))
        out.sort(key=lambda i: i.detected_at, reverse=True)
        return out[:limit]

    def find(self, incident_id: str) -> loop.Incident | None:
        """`incident()`, falling back to the store. Read paths only.

        Not used to DECIDE `approve()` or `reject()`: those gate on
        `_awaiting`, which only the startup settle repopulates from the store
        (ADR 0028 amendment). `_close_parked` uses it only to find the
        incident whose status it then moves. See `Incident.from_dict`.
        """
        found = self.incident(incident_id)
        if found is not None:
            return found
        record = self.store.get(incident_id)
        return loop.Incident.from_dict(record) if record else None

    def fleet_metrics(self) -> dict[str, Any]:
        return self.store.fleet_metrics()

    def awaiting(self) -> list[str]:
        return sorted(self._awaiting)

    def parked_used_rca(self, incident_id: str) -> bool:
        """How the parked plan was derived, so the API can report it honestly."""
        return bool(self._awaiting.get(incident_id, {}).get("use_rca", True))

    def incident(self, incident_id: str) -> loop.Incident | None:
        return self._incidents.get(incident_id)

    def _remember(self, inc: loop.Incident) -> None:
        if inc.incident_id not in self._incidents:
            self._order.append(inc.incident_id)
        self._incidents[inc.incident_id] = inc
        while len(self._order) > HISTORY_MAX:
            self._incidents.pop(self._order.pop(0), None)
        # Best-effort. An unreachable database must never stop a heal.
        self.store.save(inc.to_dict())

    # --- running ------------------------------------------------------------

    def _rca_stage(self, client: TargetClient, publish: Any) -> loop.RcaStage:
        """The same stage `harness/rca_f06_live.py` builds, plus two events.

        `evidence collected` and `diagnosis returned` are only observable from
        inside this wrapper, because the loop sees RCA as one opaque call.
        """
        s = self.settings
        llm = providers.build_with_backup(
            s.llm_provider, s.llm_model, ollama_base_url=s.llm_base_url,
            backup_provider=s.llm_backup_provider,
            backup_model=s.llm_backup_model)
        manifest = self.manifest()
        spec = manifest.evidence
        # ADR 0038: a target that declares its evidence also gets its own
        # service list, the manifest's, the one permit() checks. Without a
        # declaration, the setting simple-rag has always used.
        services = set(manifest.services) if spec else set(s.target_services())
        fp = manifest.baseline.corpus_fingerprint if manifest.baseline else None
        prompt_path = (PROMPT_PATH.with_name("diagnose_no_retrieval.txt")
                       if spec and not spec.retrieval else None)
        baseline_value, _ = self.baseline()
        baseline_doc = self.baseline_doc()

        def stage(
            fast_result: fast.FastVerificationResult,
            detection: det.Detection,
            baseline: float | None,
        ) -> Any:
            frame = ev.collect(
                client, s.prometheus_url, _promql, fast_result,
                baseline_rerank_threshold=baseline if baseline is not None else baseline_value,
                # The whole captured snapshot, so every config line in the
                # frame carries its own known-good. Without it `F08` is not
                # diagnosable from the evidence at all.
                baseline_settings=dict(baseline_doc.get("settings") or {}),
                baseline_config_hash=str(baseline_doc.get("config_hash") or ""),
                baseline_prompt_files=dict(
                    (baseline_doc.get("prompt_version") or {}).get("files") or {}
                ),
                # Digests say what changed; only captured text can be restored.
                prompts_restorable=bool(baseline_doc.get("prompt_contents")),
                spec=spec,
                declared_services=sorted(services),
                declared_corpus_chunks=fp.chunks if fp else None,
            )
            publish("evidence", "ok",
                    f"evidence collected: {len(frame.items)} citable items"
                    + (f"; {len(frame.problems)} collection problem(s)"
                       if frame.problems else ""))
            return diagnose(
                frame, detection, s.confidence_threshold, llm=llm,
                declared_services=services, prompt_path=prompt_path,
            )

        return stage

    async def start(
        self, use_rca: bool = True, approved: loop.ApprovedPlan | None = None,
        started_by: str = "operator",
    ) -> loop.Incident:
        """Begin a run. Returns as soon as the incident exists, not when it ends."""
        approved_from = approved.incident_id if approved else ""
        with self._lock:
            if self._running:
                raise LoopBusyError(
                    f"a loop run is already in flight ({self._running}); "
                    f"one writer at a time"
                )
            baseline_value, source = self.baseline()
            # ADR 0038: the rerank threshold stood in for "a capture exists",
            # and still does for any target with retrieval. A target that
            # declares none has no threshold to capture, so there the capture
            # itself is what must exist; the validator then requires the
            # known-good each repair writes.
            if not self._needs_rerank():
                doc, source = newest_baseline_doc(
                    self.settings.baselines_dir(), self.project, need_rerank=False)
                missing = not doc
            else:
                missing = baseline_value is None
            if missing:
                raise NoBaselineError(
                    "no baseline capture under harness/baselines/. Run "
                    "`make onboard` against a healthy target first: a rollback "
                    "with no recorded known-good value would be a guess."
                )
            incident_id = new_incident_id(datetime.now(UTC))
            self._running = incident_id

        # Everything from here to the thread start can raise - an unreadable
        # manifest, an LLM provider that will not build - and only the worker
        # clears the slot. Released here instead, or one bad setting left the
        # loop "already in flight" until the process restarted.
        try:
            event_loop = asyncio.get_running_loop()

            def publish(stage: str, status: str, message: str) -> None:
                bus.publish_threadsafe(
                    event_loop, stage, status, message, incident_id=incident_id
                )
                # The same sink the console watches, now also marking the
                # run span. Riding the existing callback rather than adding
                # calls inside `loop.run_once` keeps the loop free of
                # telemetry entirely; `stage_event` swallows and is a no-op
                # when no collector is configured.
                telemetry.stage_event(stage, status, message)

            # Resolved before the first event, so a manifest that will not parse is
            # reported to the caller rather than surfacing inside a worker thread.
            try:
                policy = self.policy()
                faults = self.manifest().faults
                spec = self.manifest().evidence
                app_service = spec.application_service if spec else "backend"
                # F02's floor is 2 x this (ADR 0038). simple-rag declares 4.0.
                latency_slo = next((x.threshold for x in self.manifest().slo
                                    if x.name == "llm_latency_p95"), None)
            except Exception as exc:
                # A missing safety policy is the same class of refusal as a missing
                # baseline: there is nothing safe to run under.
                raise NoBaselineError(
                    f"the manifest could not be read, so there is no safety policy "
                    f"to run under: {exc}"
                ) from exc

            publish("run", "started",
                    (f"operator APPROVED {approved_from}; re-detecting and "
                     f"re-preparing against the target as it is now; the approval "
                     f"covers only the plan that was approved. "
                     if approved_from else f"{started_by} started a loop run ")
                    + f"mode {policy.mode}; baseline {baseline_value} from {source}; "
                    + ("LLM RCA enabled" if use_rca else "deterministic only"))
            logger.info("run started", incident_id=incident_id, mode=str(policy.mode),
                        rca=use_rca, approved_from=approved_from or None,
                        started_by=started_by)

            client = self.client()
            rca_stage = self._rca_stage(client, publish) if use_rca else None

            inc = loop.Incident(
                incident_id=incident_id,
                project=self.project,
                detected_at=datetime.now(UTC).isoformat(timespec="seconds"),
            )
            self._remember(inc)

            # A @contextmanager is also a decorator, which wraps the whole
            # run in one span without re-indenting the body. No-op when no
            # collector is configured.
            @telemetry.heal_span(incident_id)
            def work() -> None:
                try:
                    result = loop.run_once(
                        client,
                        self.settings.prometheus_url,
                        self.fast_set_path(),
                        _promql,
                        baseline_value,
                        project=self.project,
                        incident_id=incident_id,
                        rca=rca_stage,
                        on_event=publish,
                        safety=self.safety,
                        policy=policy,
                        audit=self.audit,
                        approved=approved,
                        repair_values=self.repair_values(),
                        baseline=self.baseline_doc(),
                        is_promoted=self.kb.is_promoted,
                        on_resolved=self._on_incident_resolved,
                        faults=faults,
                        application_service=app_service,
                        llm_latency_slo_s=latency_slo,
                    )
                    # Park the plan and free the slot BEFORE the result is
                    # visible. The status used to be stored first and the slot
                    # freed last, with the store writes in between, so an
                    # approve that read AWAITING_APPROVAL at once got 409 (not
                    # parked yet, or a run still in flight). The bench does
                    # exactly that, and lost a heal to it (2026-11-19). The
                    # target work is finished here; what follows only writes
                    # the store, so another run may safely start meanwhile.
                    with self._lock:
                        if result.status is loop.IncidentStatus.AWAITING:
                            # The human now has the plan, the risk tier, the
                            # pre-state and the inverse, which is everything the
                            # approval dialog needs (DESIGN_SYSTEM §7.7).
                            self._awaiting[incident_id] = {  # parked-ok: status is AWAITING
                                "baseline_value": baseline_value,
                                "policy": policy,
                                # How this plan was DERIVED, so approving it
                                # re-derives it the same way. See `approve()`.
                                "use_rca": use_rca,
                                # WHAT the operator is about to be shown, so the
                                # approval binds to it (ADR 0025).
                                "plan": loop.ApprovedPlan.of(result),
                                "at": datetime.now(UTC).isoformat(timespec="seconds"),
                            }
                        # In memory under the same lock that makes the plan
                        # approvable: until then `find()` returned the RUNNING
                        # placeholder, and an approve in that gap raised an
                        # illegal RUNNING -> APPROVED. The store write follows.
                        self._incidents[incident_id] = result
                        self._running = ""
                    self._remember(result)
                    self._record_learning_signals(result)
                    telemetry.record_incident(result)
                    if result.decision:
                        self.store.save_decision(incident_id, result.decision)
                    hypotheses = hypotheses_from(result)
                    if hypotheses:
                        self.store.save_hypotheses(incident_id, hypotheses)
                    ok = result.status is loop.IncidentStatus.RESOLVED
                    # A parked plan is not a failure: it waits for a person.
                    # Sent as "failed", the console drew a red cross and a
                    # failed ring stage while the Approve button was live.
                    quiet = result.status in (loop.IncidentStatus.NO_FAULT,
                                              loop.IncidentStatus.AWAITING)
                    publish(
                        "resolve",
                        "ok" if ok else ("info" if quiet else "failed"),
                        result.outcome or result.escalation_reason or str(result.status),
                    )
                    log_run_end(result)
                except Exception as exc:
                    # Total on purpose: this runs in a worker thread, where an
                    # escaping exception would vanish and leave the slot held.
                    logger.exception("loop run failed", incident_id=incident_id)
                    loop.transition(inc, loop.IncidentStatus.ESCALATED)
                    inc.escalation_reason = f"{type(exc).__name__}: {exc}"
                    inc.outcome = "escalated; the run did not complete"
                    self._remember(inc)
                    telemetry.record_incident(inc)
                    publish("resolve", "failed", inc.escalation_reason)
                finally:
                    with self._lock:
                        # Only our own slot: it may already be free, and taken
                        # by a newer run, since the result above was ready.
                        if self._running == incident_id:
                            self._running = ""

            threading.Thread(
                target=work, name=f"kavach-loop-{incident_id}", daemon=True
            ).start()
        except BaseException:
            with self._lock:
                self._running = ""
            raise
        return inc

    # --- automatic checks (ADR 0032) ----------------------------------------

    def auto_check_state(self) -> dict[str, Any]:
        return {
            "enabled": self._auto_on,
            "every_s": self.settings.auto_check_every_s,
            "next_at": (self._auto_next.isoformat(timespec="seconds")
                        if self._auto_on and self._auto_next else None),
            "last_at": self._auto_last.get("at"),
            "last_result": self._auto_last.get("result", ""),
        }

    def set_auto_check(self, enabled: bool) -> None:
        """Switch automatic checks on or off. Audited like a mode change: a run
        that nobody started is the kind of thing to account for."""
        previous = self._auto_on
        self._auto_on = enabled
        self._auto_next = None          # on: the first check is the next tick
        self.audit.append("auto_check_change", actor="operator",
                          previous=previous, enabled=enabled,
                          every_s=self.settings.auto_check_every_s)
        logger.info("automatic checks switched", enabled=enabled,
                    every_s=self.settings.auto_check_every_s)

    async def auto_check_tick(self, now: datetime) -> str:
        """One tick of the automatic checker; returns what it did.

        It never runs while a plan waits for approval. Each such run would
        re-find the same fault, park a duplicate incident and spend a slot of
        the hourly limit, and five of them would leave the limit refusing the
        operator's own Approve.
        """
        if not self._auto_on:
            return "off"
        if self._auto_next is not None and now < self._auto_next:
            return "waiting"
        self._auto_next = now + timedelta(seconds=self.settings.auto_check_every_s)
        if self.busy:
            result = f"skipped: {self.running_incident_id} is already running"
        elif self._awaiting:
            result = (f"skipped: {len(self._awaiting)} plan(s) waiting for approval "
                      f"({', '.join(self.awaiting())})")
        else:
            try:
                inc = await self.start(use_rca=True, started_by="automatic check")
                result = f"started {inc.incident_id}"
            except Exception as exc:
                result = f"not started: {type(exc).__name__}: {exc}"
                logger.warning("automatic check not started", error=str(exc))
        self._auto_last = {"at": now.isoformat(timespec="seconds"), "result": result}
        return result

    # --- approval -----------------------------------------------------------

    async def approve(self, incident_id: str) -> loop.Incident:
        """A human authorised the parked plan. Re-run it as AUTONOMOUS.

        Re-running rather than resuming a stored plan is deliberate. The world
        may have moved since the operator looked: the fault may have cleared,
        the pre-state may be stale, another writer may have touched the target.
        Re-detecting and re-preparing means the action that executes is built
        against the target as it is NOW, and the pre-state witness it records
        is the real one. A resumed plan would restore a value that was true
        when the dialog opened.

        What the approval authorises is the PLAN the operator was shown -
        fault, service, action and requested settings - rebuilt against the
        target as it is now, not a frozen payload. A re-run that reaches a
        different plan runs unapproved, which in APPROVAL mode parks it again
        (ADR 0025). The re-run still passes `permit()`: every other rule,
        including the deny-list and the breaker, is evaluated again.
        """
        with self._lock:
            if incident_id not in self._awaiting:
                raise NotAwaitingError(
                    f"{incident_id} is not awaiting approval; "
                    f"waiting: {sorted(self._awaiting) or 'none'}"
                )
            if self._running:
                raise LoopBusyError(
                    f"a loop run is already in flight ({self._running})"
                )
            parked = self._awaiting.pop(incident_id)  # parked-ok: closed or re-parked below
        plan: loop.ApprovedPlan = parked["plan"]

        self.audit.append("approved", incident_id=incident_id, actor="operator",
                          note="re-detected and re-prepared; the approval covers "
                               "this plan only",
                          plan=plan.to_dict())
        # The approval travels as evidence on the request, NOT as a mode
        # override. Flipping the project to AUTONOMOUS for the duration was the
        # first implementation and it did not work: AUTONOMOUS routes a MEDIUM
        # action to the sandbox, which does not exist until P7, so the approved
        # re-run parked at AWAITING_APPROVAL a second time and the operator's
        # yes healed nothing. The mode on the project stays exactly as it is.
        # Re-derive the plan THE WAY IT WAS DERIVED, not always with RCA on.
        # Forcing RCA here discarded an operator's approval in a live F01 run:
        # the parked plan came from deterministic detection, the approved
        # re-run went through the LLM, the LLM diagnosed a different fault
        # class, the validator correctly rejected the disagreement, and the
        # incident escalated. The human had approved a sound plan and the
        # system answered by doing nothing - because approval silently changed
        # the pipeline. What a human approves is the decision, and the decision
        # has to be reached the same way twice. Since ADR 0025 the LLM is only
        # asked again if the detector no longer agrees with the approved plan.
        try:
            new = await self.start(
                use_rca=bool(parked.get("use_rca", True)),
                approved=plan,
            )
        except Exception as exc:
            # Nothing ran: `start()` raises only before its worker exists.
            # Park the plan again so the approval is not lost with the error.
            with self._lock:
                self._awaiting.setdefault(incident_id, parked)  # parked-ok: still AWAITING
            self.audit.append("approval_not_run", incident_id=incident_id,
                              reason=f"{type(exc).__name__}: {exc}")
            raise
        self._close_parked(incident_id, loop.IncidentStatus.APPROVED,
                           outcome=(f"approved by the operator; the fix runs as "
                                    f"{new.incident_id}"))
        logger.info("plan approved", incident_id=incident_id, fix_run=new.incident_id)
        return new

    def reject(self, incident_id: str, reason: str) -> None:
        """A human refused the plan. The reason is required, and recorded.

        Required because a rejection without one teaches nobody anything, and
        the knowledge base (P7) is built from exactly these.
        """
        # Checked BEFORE the plan is removed. Checked after, a reason of three
        # spaces passed the API's length rule, was refused here, and took the
        # parked plan with it: the incident could then be neither approved nor
        # rejected.
        if not reason.strip():
            raise ValueError("a rejection needs a reason")
        with self._lock:
            if incident_id not in self._awaiting:
                raise NotAwaitingError(f"{incident_id} is not awaiting approval")
            self._awaiting.pop(incident_id)  # parked-ok: closed just below
        self.audit.append("rejected", incident_id=incident_id,
                          actor="operator", reason=reason)
        logger.info("plan rejected", incident_id=incident_id, reason=reason)
        self._close_parked(incident_id, loop.IncidentStatus.ESCALATED,
                           outcome="not executed; the operator refused the plan",
                           escalation_reason=f"rejected by operator: {reason}")

    def _close_parked(self, incident_id: str, to: loop.IncidentStatus, *,
                      outcome: str, escalation_reason: str = "") -> None:
        """The status half of taking a plan out of `_awaiting`.

        A parked incident is two things that must agree: its plan here and
        its AWAITING status. Every exit from parking ends here, which finds the
        incident in memory OR the store: a plan restored after a restart has
        its incident only in the store. Reject used to look in memory alone,
        so a restored plan, once rejected, kept reading AWAITING_APPROVAL.
        """
        inc = self.find(incident_id)
        if inc is None:
            logger.warning("parked incident not found to close", incident_id=incident_id)
            return
        loop.transition(inc, to)
        inc.outcome = outcome
        if escalation_reason:
            inc.escalation_reason = escalation_reason
        self._remember(inc)

    # --- self-learning & self-improving hooks -------------------------------

    def _on_incident_resolved(self, inc: loop.Incident) -> None:
        """Post-resolution hook: extract error signature, root cause, and fix into KB."""
        rb = self.kb.generate_from_incident(inc.to_dict())
        if rb is not None:
            self.audit.append(
                "runbook_learned",
                incident_id=inc.incident_id,
                runbook_id=rb.id,
                app_id=rb.app_id,
                winning_fix=rb.winning_fix,
                promoted=rb.promoted,
            )

    def _record_learning_signals(self, inc: loop.Incident) -> None:
        """Update adaptive baselines, anti-loop state, and failure penalties."""
        if inc.status is loop.IncidentStatus.NO_FAULT:
            self.safety.anti_loop.mark_stabilized(inc.app_id)
            pre = (inc.detection or {}).get("pre_verification") or {}
            self._update_baseline_from_probe(inc.app_id, pre)
        elif inc.status is loop.IncidentStatus.RESOLVED:
            self._update_baseline_from_probe(inc.app_id, inc.verification or {})
        elif inc.status is loop.IncidentStatus.ESCALATED and (inc.action or {}).get("executed"):
            fix = str((inc.action or {}).get("action") or inc.planned_action or "")
            if fix:
                self.kb.record_outcome(
                    inc.app_id, inc.fault_class or "", fix, success=False
                )

    def _update_baseline_from_probe(self, app_id: str, probe: dict[str, Any]) -> None:
        if not probe:
            return
        total_s = float(probe.get("total_s") or 0.0)
        pass_rate = float(probe.get("pass_rate") or 1.0)
        health_ok = bool(probe.get("health_ok", True))
        error_rate = max(0.0, 1.0 - pass_rate)
        health_score = pass_rate if health_ok else 0.0
        self.baselines.update(
            app_id,
            latency_s=total_s,
            error_rate=error_rate,
            health_score=health_score,
        )

    def submit_feedback(
        self,
        incident_id: str,
        *,
        rejected_ai_fix: bool = True,
        manual_fix: str,
        root_cause: str = "",
        error_signature: str = "",
        notes: str = "",
        app_id: str | None = None,
    ) -> Runbook:
        """Record a human override and save the verified manual fix as a high-priority runbook."""
        inc = self.find(incident_id)
        if inc is None:
            raise IncidentNotFoundError(incident_id)
        rb = self.kb.record_human_override(
            inc.to_dict(),
            manual_fix=manual_fix,
            root_cause=root_cause,
            error_signature=error_signature,
            notes=notes,
            app_id=app_id,
        )
        self.audit.append(
            "human_feedback",
            incident_id=incident_id,
            actor="operator",
            rejected_ai_fix=rejected_ai_fix,
            runbook_id=rb.id,
            manual_fix=rb.winning_fix,
            priority=rb.priority,
        )
        return rb
