"""Tests for the self-learning & self-improving backend engine."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from kavach import loop
from kavach.api import routes
from kavach.api.runner import LoopRunner
from kavach.config import Settings
from kavach.executor import catalogue as _catalogue  # noqa: F401
from kavach.executor.base import LOW, MEDIUM, ActionRegistry
from kavach.knowledge.baselines import AdaptiveBaselineTracker
from kavach.knowledge.store import HUMAN_OVERRIDE_PRIORITY, KnowledgeBaseStore
from kavach.main import create_app
from kavach.safety.engine import ActionRequest, ProjectPolicy, SafetyEngine, Verdict
from kavach.safety.limits import AntiLoopGuard, Limits


def _resolved_incident(
    incident_id: str = "INC-100",
    project: str = "simple-rag",
    fault_class: str = "F06",
    action_name: str = "rollback_config",
) -> loop.Incident:
    inc = loop.Incident(
        incident_id=incident_id,
        project=project,
        status=loop.IncidentStatus.RESOLVED,
        fault_class=fault_class,
        fault_name="retrieval_collapse",
        service="backend",
        planned_action=action_name,
        detection={
            "verdict": "FAULT",
            "reasons": ["empty_context_ratio=0.92 > 0.20"],
        },
        rca={
            "diagnosis": {
                "fault_class": fault_class,
                "reasoning": "rerank_threshold raised to 0.999",
            }
        },
        action={
            "action": action_name,
            "executed": True,
            "requested_settings": {"rerank_threshold": 0.35},
        },
        outcome=f"resolved: {action_name} applied",
    )
    return inc


def _make_registry() -> ActionRegistry:
    reg = ActionRegistry()

    class _DummyAction:
        incident_id = "INC-1"
        name = "rollback_config"
        risk_tier = MEDIUM

        def prepare(self, client: object) -> None:
            pass

        def execute(self, client: object) -> None:
            pass

        def invert(self, client: object) -> None:
            pass

        def verify_applied(self, client: object) -> tuple[bool, str]:
            return True, "ok"

        def verify_restored(self, client: object) -> tuple[bool, str]:
            return True, "ok"

        def unchanged_elsewhere(self, client: object) -> tuple[bool, str]:
            return True, "ok"

        def to_dict(self) -> dict[str, object]:
            return {}

    reg.register("rollback_config", lambda *_a: _DummyAction(), MEDIUM, _DummyAction)
    reg.register("switch_llm_endpoint", lambda *_a: _DummyAction(), LOW, _DummyAction)
    reg.register(
        "apply_patch", lambda *_a: _DummyAction(), "HIGH", _DummyAction, tier_is_fixed=True
    )
    return reg


# --- 1. Incident schema alignment -------------------------------------------


def test_incident_exposes_shadab_contract_fields() -> None:
    inc = _resolved_incident()
    assert inc.app_id == "simple-rag"
    assert inc.resolution_status == "RESOLVED"
    assert inc.applied_fix == "rollback_config"

    d = inc.to_dict()
    assert d["app_id"] == "simple-rag"
    assert d["resolution_status"] == "RESOLVED"
    assert d["applied_fix"] == "rollback_config"

    restored = loop.Incident.from_dict(d)
    assert restored.app_id == "simple-rag"
    assert restored.applied_fix == "rollback_config"


# --- 2. Auto-Runbook Generation & RAG Confidence Scoring --------------------


def test_auto_runbook_generation_and_rag_ranking() -> None:
    kb = KnowledgeBaseStore()
    inc = _resolved_incident()

    rb = kb.generate_from_incident(inc.to_dict())
    assert rb is not None
    assert rb.app_id == "simple-rag"
    assert rb.fault_class == "F06"
    assert rb.winning_fix == "rollback_config"
    assert rb.success_count == 1
    assert rb.promoted is False
    assert len(rb.embedding) == 768

    # Non-resolved incident must not generate a runbook.
    escalated = _resolved_incident(incident_id="INC-101")
    escalated.status = loop.IncidentStatus.ESCALATED
    assert kb.generate_from_incident(escalated.to_dict()) is None

    # Search finds the learned runbook.
    hits = kb.search("empty_context_ratio retrieval_collapse", app_id="simple-rag")
    assert len(hits) == 1
    assert hits[0].runbook.id == rb.id


def test_confidence_scoring_quarantines_failing_fix_and_promotes_reliable_fix() -> None:
    kb = KnowledgeBaseStore(promotion_threshold=3)
    good = kb.upsert_runbook(
        app_id="app-a",
        fault_class="F06",
        error_signature="F06:retrieval_collapse",
        root_cause="bad threshold",
        winning_fix="rollback_config",
    )
    bad = kb.upsert_runbook(
        app_id="app-a",
        fault_class="F06",
        error_signature="F06:retrieval_collapse",
        root_cause="restart workaround",
        winning_fix="restart_container",
    )

    # Good fix gets 2 more clean successes -> 3 consecutive -> promoted.
    kb.record_outcome("app-a", "F06", "rollback_config", success=True)
    kb.record_outcome("app-a", "F06", "rollback_config", success=True)
    assert good.consecutive_successes == 3
    assert good.promoted is True
    assert kb.is_promoted("app-a", "F06", "rollback_config") is True

    # Bad fix fails twice -> quarantined and excluded from default search.
    kb.record_outcome("app-a", "F06", "restart_container", success=False)
    kb.record_outcome("app-a", "F06", "restart_container", success=False)
    assert bad.quarantined is True
    assert bad.promoted is False

    hits = kb.search("F06 retrieval_collapse", app_id="app-a")
    assert [h.runbook.id for h in hits] == [good.id]


# --- 3. Adaptive Baselines --------------------------------------------------


def test_adaptive_baselines_learn_per_app_and_detect_anomalies() -> None:
    tracker = AdaptiveBaselineTracker(min_samples=3, z_threshold=3.0)

    # App A normally has ~1.0s latency; App B normally has ~8.0s latency.
    for lat in (0.9, 1.0, 1.1, 1.0):
        tracker.update("app-a", latency_s=lat, error_rate=0.0, health_score=1.0)
    for lat in (7.8, 8.0, 8.2, 8.0):
        tracker.update("app-b", latency_s=lat, error_rate=0.0, health_score=1.0)

    # 3.5s is anomalous for app-a, but completely normal for app-b.
    rep_a = tracker.check_anomaly("app-a", latency_s=3.5, error_rate=0.0, health_score=1.0)
    rep_b = tracker.check_anomaly("app-b", latency_s=3.5, error_rate=0.0, health_score=1.0)
    assert rep_a.anomalous is True
    assert rep_b.anomalous is False


# --- 4. Autonomous Promotion & Anti-Loop Escalation -------------------------


def test_autonomous_promotion_respects_simulation_and_high_tier() -> None:
    engine = SafetyEngine(_make_registry())
    base_req = ActionRequest(
        action="rollback_config",
        incident_id="INC-1",
        service="backend",
        fault_class="F06",
        compose_project="proj",
        has_inverse=True,
        confidence=0.95,
        diagnosis_class="F06",
        app_id="simple-rag",
        promoted_by_kb=True,
    )

    # SIMULATION still never executes even when promoted.
    sim_policy = ProjectPolicy(
        name="simple-rag",
        compose_project="proj",
        services=frozenset({"backend"}),
        allowed_actions=frozenset({"rollback_config", "apply_patch"}),
        mode="SIMULATION",
    )
    assert engine.permit(base_req, sim_policy).verdict is Verdict.REQUIRE_APPROVAL

    # APPROVAL mode promotes non-HIGH fix to ALLOW_AUTO once promoted_by_kb=True.
    app_policy = ProjectPolicy(
        name="simple-rag",
        compose_project="proj",
        services=frozenset({"backend"}),
        allowed_actions=frozenset({"rollback_config", "apply_patch"}),
        mode="APPROVAL",
    )
    assert engine.permit(base_req, app_policy).verdict is Verdict.ALLOW_AUTO

    # Unpromoted still requires approval.
    unpromoted = ActionRequest(
        action="rollback_config",
        incident_id="INC-2",
        service="backend",
        fault_class="F06",
        compose_project="proj",
        has_inverse=True,
        confidence=0.95,
        diagnosis_class="F06",
        app_id="simple-rag",
        promoted_by_kb=False,
    )
    assert engine.permit(unpromoted, app_policy).verdict is Verdict.REQUIRE_APPROVAL

    # HIGH tier never auto-executes even if promoted_by_kb=True.
    high_req = ActionRequest(
        action="apply_patch",
        incident_id="INC-3",
        service="backend",
        fault_class="F07",
        compose_project="proj",
        has_inverse=True,
        confidence=0.95,
        diagnosis_class="F07",
        app_id="simple-rag",
        promoted_by_kb=True,
    )
    assert engine.permit(high_req, app_policy).verdict is Verdict.REQUIRE_APPROVAL


def test_anti_loop_escalation_stops_repeating_fix_and_resets_on_stabilize() -> None:
    limits = Limits(anti_loop_repeats=3, anti_loop_window=timedelta(minutes=30))
    guard = AntiLoopGuard(limits)
    engine = SafetyEngine(_make_registry(), anti_loop=guard)
    policy = ProjectPolicy(
        name="simple-rag",
        compose_project="proj",
        services=frozenset({"backend"}),
        allowed_actions=frozenset({"rollback_config"}),
        mode="APPROVAL",
    )

    t0 = datetime.now(UTC)
    for idx in range(3):
        guard.record_attempt("simple-rag", "rollback_config", stabilized=False, now=t0)
        assert idx >= 0

    req = ActionRequest(
        action="rollback_config",
        incident_id="INC-LOOP",
        service="backend",
        fault_class="F06",
        compose_project="proj",
        has_inverse=True,
        confidence=0.95,
        diagnosis_class="F06",
        app_id="simple-rag",
    )
    decision = engine.permit(req, policy)
    assert decision.verdict is Verdict.DENY
    assert any("anti_loop" in r for r in decision.reasons)

    # Once stabilized, the guard clears and permits again.
    guard.mark_stabilized("simple-rag")
    assert engine.permit(req, policy).verdict is Verdict.REQUIRE_APPROVAL


# --- 5. Feedback & Knowledge Base API Endpoints -----------------------------


def test_feedback_and_knowledge_base_api_endpoints(tmp_path: Path) -> None:
    settings = Settings(kavach_root=str(tmp_path))
    runner = LoopRunner(settings)
    inc = _resolved_incident(incident_id="INC-FB-1")
    inc.status = loop.IncidentStatus.ESCALATED
    runner._remember(inc)

    old_runner = routes._runner
    routes._runner = runner
    try:
        client = TestClient(create_app())

        # Human override feedback -> 201 high-priority runbook.
        resp = client.post(
            "/v1/incidents/INC-FB-1/feedback",
            json={
                "rejected_ai_fix": True,
                "manual_fix": "rollback_prompt",
                "root_cause": "answer.txt was corrupted",
                "notes": "Verified manually on stage",
            },
        )
        assert resp.status_code == 201
        rb = resp.json()
        assert rb["winning_fix"] == "rollback_prompt"
        assert rb["source"] == "human_override"
        assert rb["priority"] == HUMAN_OVERRIDE_PRIORITY
        rb_id = rb["id"]

        # GET /v1/knowledge-base lists and searches it.
        listed = client.get("/v1/knowledge-base?query=answer.txt")
        assert listed.status_code == 200
        data = listed.json()
        assert data["total"] == 1
        assert data["items"][0]["id"] == rb_id

        # Root alias also works.
        alias_list = client.get("/knowledge-base")
        assert alias_list.status_code == 200
        assert alias_list.json()["total"] == 1

        # DELETE /v1/knowledge-base/{id} prunes it.
        deleted = client.delete(f"/v1/knowledge-base/{rb_id}")
        assert deleted.status_code == 204
        assert client.delete(f"/v1/knowledge-base/{rb_id}").status_code == 404

        # Unknown incident returns 404.
        missing = client.post(
            "/v1/incidents/INC-MISSING/feedback",
            json={"manual_fix": "rollback_config"},
        )
        assert missing.status_code == 404
    finally:
        routes._runner = old_runner
