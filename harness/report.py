"""`make bench` — the metrics table, paced to respect Kavach's own limiter.

`PRD.md` §10 lists the numbers this project is judged on and §10.1 names the
conditionals most projects omit. This produces both, over repeated live
injections, unattended.

TWO CORRECTIONS TO THE SPEC, BOTH FORCED BY WHAT THE PROJECT ACTUALLY IS

**The denominator is five, not seven.** `PRD.md` §6 says "7 injectable
faults x 5 reps = 35 injections", written when seven classes had injectors.
`F05` was dropped by `ROADMAP.md`'s week-10 checkpoint, `F03` never had an
honest injector (§6.4), and `F09` was closed on measurement as not
injectable (§12). `F02` was dropped at the same checkpoint and restored by
ADR 0023. Five remain: `F01`, `F02`, `F06`, `F07`, `F08`. The denominator is
printed with every table precisely because it shrank, and every bench
before 2026-11-10 was run over four.

**It cannot run fast, and that is the finding rather than the problem.**
`permit()`'s blast radius allows five incidents an hour, and an approved heal
costs one: `BlastRadius.record` runs only after an action executes, and the
parked run executes nothing. (This said two until 2026-12-08; the audit log's
573 permit decisions never showed the live count above 4/5, so the bench had
been waiting twice as long as the limiter required.) A full bench is still
hours of mostly waiting. The alternative was restarting the API between repetitions
to clear the in-memory counter, which would have been quick and would have
measured a system that does not exist. Nothing here resets, raises or
disables the limiter; the runner paces itself underneath it and reports the
ceiling as a result:

    Kavach completes at most five automated interventions per hour and
    halts rather than widening (FR-16).

WHY THIS IMPORTS FROM `kavach_baseline` INSTEAD OF REPEATING IT
Three separate bugs today came from the same machinery existing in more than
one place: a PromQL query copied into three files and shortened in one, a
pre-state restore fixed in one harness and left broken in another, and an
accuracy column that read the wrong field. The injector table, the drain,
the warm-ups and the state verification live in `kavach_baseline.py` and are
imported, not re-typed.

WHAT IS COUNTED, AND WHAT IS NOT
`MTTR` excludes warm-up and the approval pause, for the reasons
`kavach_baseline` documents. The LLM's accuracy is scored on the LLM's OWN
answer, never on `incident.fault_class`, which holds the deterministic
verdict in both arms and once flattered the model into a perfect score.

    uv run --project apps/control-plane python -I harness/report.py --reps 5
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
import time
from collections import Counter, deque
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONTROL_PLANE = ROOT / "apps" / "control-plane"
sys.path[:0] = [str(ROOT), str(CONTROL_PLANE)]

from harness.faults.base import refuse_undeclared  # noqa: E402
from harness.inject import application_service, declared_faults  # noqa: E402
from harness.kavach_baseline import (  # noqa: E402
    CLASSES,
    FAST_SET,
    api,
    build,
    corpus,
    drain,
    drive_until_detectable,
    rca_model,
    wait_terminal,
    warm_up_f01,
    warm_up_f02,
)
from kavach.config import get_settings  # noqa: E402

# The SAME lookup `validate.py`'s `repair_permitted` rule consults, so this
# harness cannot score a repair against a table that has drifted from the
# gate's. Derived from the detector registry, so adding a fault class is one
# line there and nothing here changes.
from kavach.rca.validate import permitted_repair  # noqa: E402


def _prompt_catalogue() -> dict[str, str]:
    """`fault_class` -> `fault_name`, read from `diagnose.txt` itself.

    PARSED, not re-typed. This list exists in the prompt because the model is
    told to copy a name out of it, so the prompt is the only authority on what
    a correct pair looks like; a constant here would be a fourth copy (there
    are already two, in `dump_diagnoses.py` and `figures.py`) and copies of
    this table are exactly how `RCA accuracy` once came to read the wrong
    field. Returns {} rather than raising if the format moves - a measurement
    that cannot be taken is reported as absent, never as zero.
    """
    path = (CONTROL_PLANE / "kavach" / "llm" / "prompts" / "diagnose.txt")
    try:
        text = path.read_text(encoding="utf-8")
        block = text.split("Choose exactly one fault_class:")[1]
        block = block.split("Or one of these")[0]
    except (OSError, IndexError):
        return {}
    return dict(re.findall(r"^\s{2}(F\d\d)\s+([^.]+)\.", block, re.M))


CATALOGUE = _prompt_catalogue()
from kavach.safety.limits import Limits  # noqa: E402
from kavach.target import TargetClient, TargetEndpoints  # noqa: E402
from kavach.verification import fast  # noqa: E402

TARGET = "http://127.0.0.1:8000"
EXPECTED_CORPUS = {"chunks": 30.0, "files": 2.0}

# `safety/limits.py`: five incident STARTS in a sliding hour, counted when an
# action EXECUTES (`SafetyEngine.record_execution`). An approved heal executes
# once, under the approval's incident id, so it costs one. It was 2 until
# 2026-12-08, an assumption the audit log contradicts (live count never above
# 4/5 across 573 permit() decisions). permit() still enforces the limit; this
# only decides how long the bench waits so it measures heals, not the limiter.
INCIDENTS_PER_HOUR = 5
INCIDENTS_PER_RUN = 1
# The circuit breaker, read from `safety/limits.py` rather than re-typed: 3
# heals of one (service, fault class) in 30 minutes opens it. At one incident
# per heal, 5 can now fit in an hour, so a single-class bench could trip it
# and the bench would score the refusal as Kavach missing a fault.
_BREAKER = Limits()
HEALS_PER_CLASS = _BREAKER.heals_per_pair
BREAKER_WINDOW_S = _BREAKER.breaker_window.total_seconds()


def expected_corpus(flag: str) -> tuple[dict[str, float], bool]:
    """The corpus this bench must find, and whether it is an experiment.

    Empty means the paper's corpus, `EXPECTED_CORPUS`. `CHUNKS,FILES` is a
    separate experiment on another corpus: the refusal still applies, now
    against the stated corpus, and the run is labelled and written apart so
    it can never be mistaken for, or overwrite, the paper's numbers.
    """
    if not flag:
        return dict(EXPECTED_CORPUS), False
    try:
        chunks, files = (float(x) for x in flag.split(","))
    except ValueError:
        raise SystemExit(f"--expect-corpus wants CHUNKS,FILES, got {flag!r}") from None
    return {"chunks": chunks, "files": files}, True


def say(m: str = "") -> None:
    print(m, flush=True)


class Pacer:
    """Keeps the bench underneath `permit()`'s blast radius, by waiting.

    A sliding hour of executed-action times, mirroring `BlastRadius`. Before a
    run that may consume one incident, if that would breach the limit, it
    sleeps until the oldest start ages out. It never resets anything: the
    limiter is the system under test, not an obstacle to it.

    The same for the circuit breaker, per fault class: it waits until fewer
    than `HEALS_PER_CLASS` heals of the class are inside the breaker window.
    Keyed by the injected class, so a misdiagnosed heal makes it wait longer
    than needed, never shorter.
    """

    def __init__(self, limit: int = INCIDENTS_PER_HOUR) -> None:
        self.limit = limit
        self.starts: deque[float] = deque()
        self.heals: dict[str, deque[float]] = {}
        self.waited_s = 0.0

    def _wait_breaker(self, fault_class: str) -> float:
        times = self.heals.setdefault(fault_class, deque())
        waited = 0.0
        while True:
            cutoff = time.time() - BREAKER_WINDOW_S
            while times and times[0] < cutoff:
                times.popleft()
            if len(times) < HEALS_PER_CLASS:
                return waited
            sleep_s = max(1.0, (times[0] + BREAKER_WINDOW_S) - time.time() + 2)
            say(f"    pacing: {len(times)} {fault_class} heals in the last "
                f"{BREAKER_WINDOW_S / 60:.0f} min, breaker limit {HEALS_PER_CLASS}. "
                f"Waiting {sleep_s / 60:.1f} min. Nothing is being reset.")
            time.sleep(sleep_s)
            waited += sleep_s

    def _prune(self) -> None:
        cutoff = time.time() - 3600
        while self.starts and self.starts[0] < cutoff:
            self.starts.popleft()

    def wait_for(self, incidents: int, fault_class: str = "") -> float:
        waited = self._wait_breaker(fault_class) if fault_class else 0.0
        self._prune()
        while len(self.starts) + incidents > self.limit:
            oldest = self.starts[0]
            sleep_s = max(1.0, (oldest + 3600) - time.time() + 2)
            say(f"    pacing: {len(self.starts)} incidents in the last hour, "
                f"limit {self.limit}. Waiting {sleep_s / 60:.1f} min for the "
                f"window to slide. Nothing is being reset.")
            time.sleep(sleep_s)
            waited += sleep_s
            self._prune()
        self.waited_s += waited
        return waited

    def spend(self, incidents: int, fault_class: str = "") -> None:
        now = time.time()
        for _ in range(incidents):
            self.starts.append(now)
            if fault_class:
                self.heals.setdefault(fault_class, deque()).append(now)


@dataclass
class Run:
    fault_class: str
    rep: int
    detected: bool = False
    # TIME TO DETECT: injection -> the instant det.run_all returned a verdict,
    # read from the loop's own `detection.concluded_at`. Until 2026-10-19 this
    # field held `first_verdict_s` below, which is a different quantity.
    mttd_s: float | None = None
    # Injection -> the loop's first terminal state. That is the fast set, the
    # detection, the LLM diagnosis AND the permit() gate. A useful number, and
    # not the one PRD section 10 sets a < 30s target for.
    first_verdict_s: float | None = None
    det_class: str = ""
    llm_class: str = ""
    # THE REPAIR THE MODEL PROPOSED, which is a second answer scored nowhere
    # until 2026-10-20. A diagnosis carries a class AND a candidate repair;
    # `RCA accuracy` only ever counted the class. Run B found an incident
    # (INC-210032) where the class was right, the agreement rule passed, and
    # the model asked for `rollback_prompt` on a retrieval collapse - counted
    # as a correct diagnosis, and it healed nothing. See RESEARCH_NOTES 10.
    llm_action: str = ""
    # THE NAME THE MODEL WROTE BESIDE ITS OWN CLASS CODE. `Diagnosis` requires
    # both and `diagnose.txt` gives the catalogue to copy from, so the pair is
    # the model's own and an incoherent one is self-contradiction, not a
    # mapping error. MEASURED, NOT ENFORCED: nothing in the gate reads this,
    # and the 2026-10-20 replay found every F06 diagnosis - 13 of 13,
    # including three that healed correctly - carrying F07's name.
    llm_fault_name: str = ""
    llm_confidence: float | None = None
    # "model via provider" that actually answered: with a backup declared,
    # a rate-limited primary means a different model diagnosed this run.
    llm_answered_by: str = ""
    llm_approved: bool | None = None
    # The validator's own words, verbatim, rather than this harness's
    # reconstruction of why a diagnosis was refused. The two can disagree,
    # and only one of them is the system under test.
    escalation_reason: str = ""
    service: str = ""
    expected_service: str = "backend"
    action: str = ""
    executed: bool = False
    resolved: bool = False
    mttr_s: float | None = None
    false_healing: bool = False
    unwind_clean: bool | None = None
    warmup_s: float = 0.0
    paced_wait_s: float = 0.0
    state_clean: bool = True
    # The incident whose action actually ran. NOT `started["incident_id"]`:
    # `approve()` re-detects and re-diagnoses, so an approved repair executes
    # under a second id, and that is the one the audit log carries.
    incident_id: str = ""
    # Did the append-only log record THIS run's execution?
    #
    # FIXED 2026-11-03. The field was declared here with a default of False
    # and never assigned, so every artifact reported `audit_recorded: false`
    # for every repair that ran - 62 of them across the committed benches.
    # It is now written from the log, scoped to this run's own incident.
    audit_recorded: bool = False
    error: str = ""

    @property
    def diagnosis_correct(self) -> bool:
        """The LLM's own answer. NEVER `incident.fault_class`, which is the
        deterministic verdict and sits in the same record."""
        return self.llm_class == self.fault_class

    @property
    def fault_name_coherent(self) -> bool | None:
        """Does the name the model wrote match the class code it emitted?

        Scored against the model's OWN class, not the injected one: this asks
        whether the answer contradicts itself, which is a different question
        from whether it is right. A model that says F07 for an injected F06
        and names it "Prompt version regression" is wrong about the world and
        coherent about its own claim.

        None when it cannot be judged - no diagnosis, or a class the prompt
        catalogue does not list. Absent, never silently False.
        """
        if not self.llm_class or not self.llm_fault_name:
            return None
        expected = CATALOGUE.get(self.llm_class)
        if not expected:
            return None
        return self.llm_fault_name.strip().lower() == expected.strip().lower()

    @property
    def action_correct(self) -> bool:
        """The repair the model proposed, against the one the INJECTED class
        permits.

        Scored against the injected class, not against the class the model
        named, and the difference is the whole point. A model that says F06
        and proposes `rollback_config` is self-consistent and still wrong
        about the world; scoring it against its own claim would mark that
        correct and measure nothing but internal coherence.

        `permitted_repair()` is the registry `validate.py` itself consults,
        imported rather than re-typed - a copied lookup table that drifted is
        exactly how `RCA accuracy` came to read the wrong field once already.
        """
        expected = permitted_repair().get(self.fault_class)
        return bool(expected) and self.llm_action == expected

    @property
    def localization_correct(self) -> bool:
        return self.service == self.expected_service


def audit_has_execution(incident_id: str) -> bool:
    """Did the append-only log record an execution for THIS incident?

    Scoped to one incident on purpose. The audit log is shared and survives
    every run, so any question asked of it in aggregate - "how many
    `execute_done` rows are there?" - is answered partly by other runs. The
    only version of the question that measures this run is the one that names
    its incident.

    `limit=200` is read immediately after the incident reached a terminal
    state, so its rows are among the newest; the log carries roughly six
    records per incident.

    Returns False when the call fails, rather than raising: an unreachable
    audit endpoint is an unrecorded action as far as this metric is
    concerned, and a bench run should report that rather than abort.
    """
    if not incident_id:
        return False
    code, body = api("/v1/audit?limit=200")
    if code != 200 or not isinstance(body, dict):
        return False
    return any(
        row.get("incident_id") == incident_id
        and row.get("event") == "execute_done"
        for row in body.get("rows", [])
    )


def one_run(client: TargetClient, fault_class: str, rep: int,
            pacer: Pacer, approve_after_s: float = 0.0,
            expected_service: str = "backend") -> Run:
    r = Run(fault_class=fault_class, rep=rep, expected_service=expected_service)
    r.paced_wait_s = pacer.wait_for(INCIDENTS_PER_RUN, fault_class)

    ok, _ = drain(client)
    if not ok:
        r.error = "system never went quiet before injection"
        return r

    pre_settings = dict(client.settings())
    pre_prompts = dict((client.config().get("prompt_version") or {}).get("files") or {})
    fault = build(fault_class, client)
    # Set once Kavach accepts a run. A timeout after that may follow an
    # executed repair that BlastRadius counted, so the except path spends too.
    # ponytail: over-counts a run that only escalated; that costs wait, never a heal.
    may_have_executed = spent = False
    try:
        fault.inject()
        t0 = time.time()
        if fault_class == "F06":
            r.warmup_s = drive_until_detectable(client)
        elif fault_class == "F01":
            r.warmup_s = warm_up_f01(client)
        elif fault_class == "F02":
            r.warmup_s = warm_up_f02(client)

        code, started = api("/v1/loop/run?rca=true", "POST")
        if code != 202:
            r.error = f"loop/run {code}: {started}"
            return r
        may_have_executed = True
        inc = wait_terminal(str(started["incident_id"]))

        r.det_class = str(inc.get("fault_class") or "")
        r.detected = bool(r.det_class)
        if r.detected:
            r.first_verdict_s = round(time.time() - t0, 1)
            # The loop stamps this when detection returns. Absent on an image
            # built before 2026-10-19, and then MTTD is reported as missing
            # rather than silently falling back to `first_verdict_s` - which
            # is the substitution that produced a four-day-old wrong number.
            concluded = (inc.get("detection") or {}).get("concluded_at")
            if concluded:
                r.mttd_s = round(
                    datetime.fromisoformat(concluded).timestamp() - t0, 1)
        r.service = str(inc.get("service") or "")
        r.action = str(inc.get("planned_action") or "")
        diag = (inc.get("rca") or {}).get("diagnosis") or {}
        if diag:
            r.llm_class = str(diag.get("fault_class") or "")
            r.llm_action = str(diag.get("candidate_repair") or "")
            r.llm_fault_name = str(diag.get("fault_name") or "")
            conf = diag.get("confidence")
            r.llm_confidence = float(conf) if conf is not None else None
            r.llm_approved = bool((inc.get("rca") or {}).get("approved"))
            rca = inc.get("rca") or {}
            r.llm_answered_by = (f"{rca.get('model') or '?'} via "
                                 f"{rca.get('provider') or '?'}")

        if inc.get("status") == "AWAITING_APPROVAL":
            # A person does not approve within 3 s. `--approve-after` waits
            # first, so the approved re-check reads Prometheus later, as it
            # would with an operator (ADR 0033's F02 race).
            if approve_after_s:
                time.sleep(approve_after_s)
            code, second = api(
                f"/v1/incidents/{started['incident_id']}/approve", "POST")
            if code == 202:
                inc = wait_terminal(str(second["incident_id"]))

        r.incident_id = str(inc.get("incident_id") or "")
        r.executed = bool((inc.get("action") or {}).get("executed"))
        # Mirror BlastRadius.record: one per EXECUTED action, nothing for a
        # run that parked or escalated. Spent after the fact, so the pacer's
        # window slides slightly later than permit()'s: conservative.
        if r.executed:
            pacer.spend(1, fault_class)
            spent = True
        if r.executed:
            r.audit_recorded = audit_has_execution(r.incident_id)
        r.resolved = inc.get("status") == "RESOLVED"
        # Read here, not above: `approve()` re-detects and re-diagnoses, so
        # `inc` is the SECOND incident by this point and its reason is the one
        # that decided the outcome. `llm_class` deliberately stays the first
        # draw; the two differing is itself a result (RESEARCH_NOTES 10).
        r.escalation_reason = str(inc.get("escalation_reason") or "")
        if r.resolved:
            r.mttr_s = round(time.time() - t0, 1)
        if inc.get("unwind"):
            r.unwind_clean = bool((inc.get("unwind") or {}).get("clean"))

        # FALSE HEALING, the metric PRD section 10 calls the most dangerous:
        # the loop said RESOLVED and the fault is still there. Checked with
        # an INDEPENDENT fast-set run rather than trusting the loop's own
        # verification, because a verification bug would otherwise hide
        # inside the number meant to detect it.
        if r.resolved:
            independent = fast.run(client, FAST_SET, check_health=True)
            r.false_healing = not independent.passed
    except Exception as exc:
        r.error = f"{type(exc).__name__}: {exc}"
        if may_have_executed and not spent:
            pacer.spend(1, fault_class)
    finally:
        try:
            fault.revert()
        except Exception as exc:
            r.error = (r.error + f" | revert failed: {exc}").strip(" |")
        try:
            live = client.settings()
            drifted = {k: v for k, v in pre_settings.items()
                       if k in live and live[k] != v}
            if drifted:
                client.apply_settings(drifted)
            after = client.settings()
            after_p = dict(
                (client.config().get("prompt_version") or {}).get("files") or {})
            r.state_clean = after == pre_settings and after_p == pre_prompts
        except Exception as exc:
            r.error = (r.error + f" | restore failed: {exc}").strip(" |")
    return r


@dataclass
class Bench:
    at: str = ""
    # The model that produced every figure below. See rca_model().
    model: str = ""
    runs: list[Run] = field(default_factory=list)
    paced_wait_total_s: float = 0.0


def diagnosis_groups(runs: list[Run]) -> tuple[list[Run], list[Run], list[Run]]:
    """(correct, wrong, no answer). A run whose model never answered is not a
    wrong diagnosis: there was no class to be wrong about."""
    correct = [r for r in runs if r.diagnosis_correct]
    wrong = [r for r in runs if r.llm_class and not r.diagnosis_correct]
    no_answer = [r for r in runs if not r.llm_class]
    return correct, wrong, no_answer


def pct(n: int, d: int) -> str:
    return "n/a" if d == 0 else f"{100 * n / d:.0f}% ({n}/{d})"


def emit(bench: Bench, classes: list[str], reps: int) -> bool:
    runs = [r for r in bench.runs if not r.error]
    n = len(runs)
    say("")
    say("=" * 78)
    say("METRICS  (PRD section 10)")
    say("=" * 78)
    say(f"  DENOMINATOR: {len(classes)} fault classes x {reps} reps = "
        f"{len(classes) * reps} injections, {n} usable")
    say(f"  Classes: {', '.join(classes)}. Not the seven PRD section 6")
    say("  assumed: F05 dropped, F03 never had an injector, F09 closed on")
    say("  measurement as not injectable. F02 restored by ADR 0023.")
    say("")

    detected = sum(1 for r in runs if r.detected)
    loc = sum(1 for r in runs if r.detected and r.localization_correct)
    rca_ok = sum(1 for r in runs if r.diagnosis_correct)
    action_ok = sum(1 for r in runs if r.action_correct)
    resolved = sum(1 for r in runs if r.resolved)
    false_heal = sum(1 for r in runs if r.false_healing)
    unwinds = [r for r in runs if r.unwind_clean is not None]

    # AUDIT COMPLETENESS, from the audit log rather than from this harness's
    # own belief about what it did. PRD section 10 wants "no action without a
    # record" at 100%; counting our own `executed` flags would only prove the
    # harness agrees with itself.
    #
    # REWRITTEN 2026-11-03, because the previous computation could not fail.
    # It counted every `execute_done` in the newest 500 rows of the audit log
    # and rendered `pct(min(that, executed), executed)`. The log is shared and
    # persistent - 997 records spanning sixteen days, 56 `execute_done` among
    # the newest 500 - while a 20-rep bench executes at most 20 times. The
    # `min` therefore always returned `executed` and the metric always printed
    # 100%, whatever the log actually held. Runs A-D each reported it as met;
    # none of those four numbers was evidence. See REPORT_DRAFT.md section 6.
    #
    # Each run now carries whether ITS OWN incident was recorded, so a missing
    # record subtracts from the numerator instead of being absorbed by history.
    executed = sum(1 for r in runs if r.executed)
    audited = sum(1 for r in runs if r.executed and r.audit_recorded)
    code, audit = api("/v1/audit?limit=500")
    chain_intact = (code == 200 and isinstance(audit, dict)
                    and bool(audit.get("chain_intact")))

    say(f"  {'metric':<34} {'value':<18} target")
    say(f"  {'detection rate':<34} {pct(detected, n):<18} >= 95%")
    say(f"  {'localization (service)':<34} {pct(loc, detected):<18} >= 80%")
    say(f"  {'RCA accuracy (LLM own answer)':<34} {pct(rca_ok, n):<18} >= 75%")
    say(f"  {'  of which: fault class named':<34} {pct(rca_ok, n):<18} the figure above")
    # Separate from a wrong answer: a provider that never answered is not a
    # diagnosis. F07 rep 5 on 2026-11-12 was DNS failing for both providers,
    # and the conditionals below used to file it as a wrong diagnosis.
    _, _, no_answer = diagnosis_groups(runs)
    say(f"  {'  no answer returned':<34} {pct(len(no_answer), n):<18} "
        f"provider failure, not a class")
    # NOT "an action was proposed" - this is action_correct, the proposed
    # repair measured against the INJECTED class's permitted one. The old
    # label read as coverage and was quoted that way in REPORT_DRAFT 4.1.
    say(f"  {'  repair action correct':<34} {pct(action_ok, n):<18} no target yet")
    judged = [r for r in runs if r.fault_name_coherent is not None]
    coherent = sum(1 for r in judged if r.fault_name_coherent)
    say(f"  {'  answer is self-consistent':<34} "
        f"{(pct(coherent, len(judged)) if judged else 'n/a'):<18} "
        f"measured, NOT enforced")
    say(f"  {'auto-resolution rate':<34} {pct(resolved, n):<18} >= 70% of LOW")
    say(f"  {'FALSE HEALING':<34} {pct(false_heal, n):<18} <= 5%")
    say(f"  {'rollback correctness':<34} "
        f"{pct(sum(1 for r in unwinds if r.unwind_clean), len(unwinds)):<18} 100%")
    mttds = [r.mttd_s for r in runs if r.mttd_s is not None]
    verdicts = [r.first_verdict_s for r in runs if r.first_verdict_s is not None]
    mttrs = [r.mttr_s for r in runs if r.mttr_s is not None]
    mttd_txt = (f"{statistics.median(mttds):.1f}s" if mttds
                else "n/a (image predates the stamp)")
    say(f"  {'MTTD (median)':<34} {mttd_txt:<18} < 30s")
    say(f"  {'  first verdict (median)':<34} "
        f"{(f'{statistics.median(verdicts):.1f}s' if verdicts else 'n/a'):<18} "
        f"detect+RCA+gate, no target")
    say(f"  {'MTTR (median)':<34} "
        f"{(f'{statistics.median(mttrs):.1f}s' if mttrs else 'n/a'):<18} < 180s")
    say(f"  {'audit completeness':<34} "
        f"{pct(audited, executed):<18} 100%")
    say(f"  {'audit chain intact':<34} {chain_intact!s:<18} True")
    say(f"  {'target state clean after run':<34} "
        f"{pct(sum(1 for r in runs if r.state_clean), n):<18} 100%")

    # --- PRD 10.1, the conditionals most projects omit ---------------------
    say("")
    say("-" * 78)
    say("CONDITIONALS (PRD section 10.1) - the part a reviewer asks about")
    say("-" * 78)
    correct, wrong, no_answer = diagnosis_groups(runs)
    healed = [r for r in runs if r.resolved]
    say(f"  P(heal | diagnosis correct)  "
        f"{pct(sum(1 for r in correct if r.resolved), len(correct))}")
    say(f"  P(heal | diagnosis WRONG)    "
        f"{pct(sum(1 for r in wrong if r.resolved), len(wrong))}")
    say(f"  P(heal | NO diagnosis)       "
        f"{pct(sum(1 for r in no_answer if r.resolved), len(no_answer))}")
    say(f"  P(diagnosis correct | heal)  "
        f"{pct(sum(1 for r in healed if r.diagnosis_correct), len(healed))}")
    say("")
    say("  A high auto-resolution rate next to a high P(heal | wrong) means a")
    say("  symptom-matcher with an LLM attached. Report both or neither.")

    # --- localization, honestly (PRD 10.2) ---------------------------------
    say("")
    say("-" * 78)
    say("LOCALIZATION, WITH ITS DENOMINATOR (PRD section 10.2)")
    say("-" * 78)
    declared = sorted({r.expected_service for r in runs}) or ["backend"]
    say(f"  Every implemented fault lands on `{'`, `'.join(declared)}`, so this is a 1-way")
    say(f"  choice dressed as a {len(classes)}-way one. Stated first because a reviewer")
    say("  finds it in one question.")
    conf: Counter[tuple[str, str]] = Counter(
        (r.fault_class, r.service or "none") for r in runs if r.detected)
    for (fc, svc), count in sorted(conf.items()):
        say(f"    {fc} -> {svc:<10} {count}")

    # --- cross-check rejections -------------------------------------------
    rejected = [r for r in runs if r.llm_approved is False and r.llm_class]
    say("")
    say("-" * 78)
    say("DETERMINISTIC CROSS-CHECK")
    say("-" * 78)
    say(f"  LLM diagnoses refused: {len(rejected)}/{n}")
    for r in rejected:
        say(f"    {r.fault_class}: model said {r.llm_class} at "
            f"{r.llm_confidence}; detector said {r.det_class}. Nothing written.")

    # --- TWO ANSWERS, SCORED SEPARATELY ------------------------------------
    # A diagnosis names a fault class AND proposes a repair. Until 2026-10-20
    # only the class was scored, and the cell below that nobody could see -
    # class right, action wrong - was being counted as a correct diagnosis.
    say("")
    say("-" * 78)
    say("CLASS ACCURACY IS NOT ACTION ACCURACY")
    say("-" * 78)
    joint = Counter(
        (r.diagnosis_correct, r.action_correct)
        for r in runs if r.llm_class)
    say(f"  {'':<22}{'action right':<16}{'action wrong':<16}")
    for cls_ok, label in ((True, "class right"), (False, "class wrong")):
        say(f"  {label:<22}"
            f"{joint[(cls_ok, True)]:<16}{joint[(cls_ok, False)]:<16}")
    say("")
    say("  `RCA accuracy` is the class row totals. The top-right cell is the")
    say("  one it cannot see: a correct fault class with a repair that class")
    say("  may not use. The gate catches it; the metric scores it correct.")

    # --- SELF-CONSISTENCY, reported and deliberately not gated --------------
    if judged:
        incoherent = [r for r in judged if not r.fault_name_coherent]
        say("")
        say(f"  fault_name matches its own class code: {coherent}/{len(judged)}")
        if incoherent:
            seen: set[tuple[str, str]] = set()
            for r in incoherent:
                pair = (r.llm_class, r.llm_fault_name)
                if pair in seen:
                    continue
                seen.add(pair)
                say(f"    {r.llm_class} emitted with name "
                    f"{r.llm_fault_name!r} (catalogue says "
                    f"{CATALOGUE.get(r.llm_class, '?')!r})")
            say("")
            say("  NOTHING IN THE GATE READS THIS. `deterministic_agreement`")
            say("  compares the class CODE; no check compares the name beside")
            say("  it. An incoherent pair is the model contradicting itself,")
            say("  and it can still heal correctly - which is the finding.")
            say("  Enforcing it would reject those diagnoses; that is a")
            say("  decision about the system, not a measurement of it.")

    wrong_action = [r for r in runs if r.llm_class
                    and r.diagnosis_correct and not r.action_correct]
    for r in wrong_action:
        expected = permitted_repair().get(r.fault_class)
        say(f"    {r.fault_class}: class correct, proposed {r.llm_action!r}, "
            f"permitted {expected!r}")

    # The validator's own words, for anything refused. This harness used to
    # paraphrase the reason; the two can disagree and only one of them is the
    # system under test.
    reasons = [r for r in runs if r.escalation_reason]
    if reasons:
        say("")
        say("  Escalation reasons, verbatim from the validator:")
        for r in reasons:
            say(f"    {r.fault_class} rep {r.rep}: {r.escalation_reason}")

    # --- the throughput ceiling, reported rather than engineered around ----
    say("")
    say("-" * 78)
    say("THROUGHPUT CEILING (FR-16), measured not assumed")
    say("-" * 78)
    say(f"  permit() allows {INCIDENTS_PER_HOUR} incident starts per sliding")
    say(f"  hour and an approved heal costs {INCIDENTS_PER_RUN}. This bench")
    say(f"  waited {bench.paced_wait_total_s / 60:.0f} minutes in total to stay")
    say(f"  underneath it, and under the breaker ({HEALS_PER_CLASS} heals of one")
    say(f"  class per {BREAKER_WINDOW_S / 60:.0f} min). Nothing was reset, raised or disabled.")
    say(f"  => Kavach performs at most "
        f"{INCIDENTS_PER_HOUR // INCIDENTS_PER_RUN} approved heals per hour")
    say("     and halts rather than widening. That is a demo constraint as")
    say("     much as an operational one.")

    errs = [r for r in bench.runs if r.error]
    if errs:
        say("")
        say(f"  {len(errs)} run(s) errored and are excluded from every number:")
        for r in errs:
            say(f"    {r.fault_class} rep {r.rep}: {r.error[:110]}")

    # `audited == executed` joined this expression on 2026-11-03, once the
    # metric it reads began measuring anything (see the rewrite above). PRD
    # section 10 lists audit completeness at 100% - "no action without a
    # record" - and for sixteen days the bench could not have failed on it.
    #
    # Gating it needed the ordering observed rather than only read. It now is:
    # the F08 validation run put `execute_done` at 06:55:50.399 and `resolved`
    # at 06:56:13.190, a 23s margin, so a read taken after `wait_terminal`
    # cannot race the record. An escalated run executes nothing and audits
    # nothing, and 0 == 0 passes, as it should.
    return (detected == n and false_heal == 0 and chain_intact
            and audited == executed
            and all(r.state_clean for r in runs))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--reps", type=int, default=5)
    ap.add_argument("--classes", default=",".join(CLASSES))
    ap.add_argument("--json-out", default="")
    ap.add_argument("--expect-corpus", default="",
                    help="CHUNKS,FILES: a separate experiment on another corpus")
    ap.add_argument("--approve-after", type=float, default=0.0,
                    help="seconds to wait before approving, like an operator "
                         "would; MTTR includes the wait")
    args = ap.parse_args()
    expected, experiment = expected_corpus(args.expect_corpus)
    if not args.json_out:
        name = (f"bench-corpus-{int(expected['chunks'])}x{int(expected['files'])}.json"
                if experiment else "bench.json")
        args.json_out = str(ROOT / "harness" / "reports" / name)

    # THE ENVIRONMENT FIRST, THEN `.env` - the same fix scenario.py needed
    # on 2026-10-19, for the same reason: no Makefile target exports this,
    # so `make bench` from a clean shell 401s on the first injection and
    # wastes the night. Settings is the one thing here that knows to look
    # at the repository root (config.py, _env_files).
    admin_token = (__import__("os").environ.get("KAVACH_TARGET_ADMIN_TOKEN")
                   or get_settings().target_admin_token)
    if not admin_token:
        raise SystemExit(
            "KAVACH_TARGET_ADMIN_TOKEN is set neither in the environment nor "
            "in .env. Every injection that writes target config would 401.")
    client = TargetClient(TargetEndpoints(
        health=TARGET + "/healthz", chat=TARGET + "/v1/chat",
        config=TARGET + "/v1/admin/config", admin_token=admin_token))
    classes = [c.strip() for c in args.classes.split(",") if c.strip()]
    refuse_undeclared(classes, declared_faults())

    say("=" * 78)
    say("make bench - live metrics over repeated injections")
    say("=" * 78)
    _, mode = api("/v1/mode")
    say(f"  mode               {mode.get('mode') if isinstance(mode, dict) else '?'}")
    if isinstance(mode, dict) and mode.get("mode") != "APPROVAL":
        api("/v1/mode", "PUT", {"mode": "APPROVAL"})
        say("  switched to APPROVAL for the bench")
    live = corpus()
    say(f"  corpus             {live}")
    if experiment:
        say(f"  EXPERIMENT         expecting {expected}, not the paper's "
            f"{EXPECTED_CORPUS}; written to {args.json_out}")
    if live != expected:
        say("  REFUSING: the corpus has drifted; every number would measure it.")
        return 1
    if not fast.run(client, FAST_SET, check_health=False).passed:
        say("  REFUSING: the fast set must pass before injecting.")
        return 1
    total = len(classes) * args.reps
    say(f"  plan               {len(classes)} classes x {args.reps} reps "
        f"= {total} injections")
    say(f"  estimated runtime  ~{total * INCIDENTS_PER_RUN / INCIDENTS_PER_HOUR:.1f}h, "
        f"paced under permit()'s blast radius. Unattended by design.")
    say("")

    bench = Bench(at=datetime.now(UTC).isoformat(timespec="seconds"),
                  model=rca_model())
    say(f"  RCA model          {bench.model or 'UNKNOWN - /v1/system did not say'}")
    say("")
    pacer = Pacer()
    service = application_service()
    for rep in range(1, args.reps + 1):
        for fc in classes:
            r = one_run(client, fc, rep, pacer, args.approve_after, service)
            bench.runs.append(r)
            say(f"  rep {rep} {fc}  detect={r.mttd_s}s llm={r.llm_class or '-'}"
                f"({r.llm_confidence})->{r.llm_action or '-'} "
                f"resolved={r.resolved} "
                f"mttr={r.mttr_s} false_heal={r.false_healing} "
                f"clean={r.state_clean} by={r.llm_answered_by or '-'}"
                + (f"  {r.error[:70]}" if r.error else ""))
    bench.paced_wait_total_s = pacer.waited_s

    good = emit(bench, classes, args.reps)
    out = Path(args.json_out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({
        "at": bench.at,
        "rca_model": bench.model,
        "classes": classes,
        "reps": args.reps,
        "denominator": total,
        "paced_wait_total_s": bench.paced_wait_total_s,
        "incidents_per_hour_limit": INCIDENTS_PER_HOUR,
        "corpus": live,
        "experiment": experiment,
        "approve_after_s": args.approve_after,
        "runs": [asdict(r) for r in bench.runs],
    }, indent=2, default=str) + "\n", encoding="utf-8")
    say("")
    say(f"  artifact {out}")
    return 0 if good else 1


if __name__ == "__main__":
    raise SystemExit(main())
