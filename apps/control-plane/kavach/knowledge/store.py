"""Self-learning runbook knowledge base with RAG vector search and confidence scoring.

Stores structured remediation runbooks learned from resolved incidents and
human overrides. Degrades gracefully to in-memory storage when Postgres is
unavailable, matching `IncidentStore`.
"""

from __future__ import annotations

import threading
import uuid
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from typing import Any

import structlog
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from kavach.db.models import KnowledgeRunbook
from kavach.knowledge.embed import cosine_similarity, embed_text

logger = structlog.get_logger(__name__)

DEFAULT_PROMOTION_THRESHOLD = 3
HUMAN_OVERRIDE_PRIORITY = 10
AUTO_PRIORITY = 1


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _now_iso() -> str:
    return _now_utc().isoformat(timespec="seconds")


@dataclass
class Runbook:
    id: str
    app_id: str
    fault_class: str
    error_signature: str
    root_cause: str
    winning_fix: str
    fix_params: dict[str, Any] = field(default_factory=dict)
    source: str = "auto"  # "auto" | "human_override"
    priority: int = AUTO_PRIORITY
    success_count: int = 1
    failure_count: int = 0
    consecutive_successes: int = 1
    consecutive_failures: int = 0
    quarantined: bool = False
    promoted: bool = False
    embedding: list[float] = field(default_factory=list)
    incident_id: str = ""
    notes: str = ""
    created_at: str = field(default_factory=_now_iso)
    updated_at: str = field(default_factory=_now_iso)

    @property
    def confidence_score(self) -> float:
        """Laplace-smoothed reliability in (0.0, 1.0)."""
        return round((self.success_count + 1) / (self.success_count + self.failure_count + 2), 4)

    def document_text(self) -> str:
        """Structured text representation used for embedding and RAG matching."""
        return (
            f"app_id: {self.app_id}\n"
            f"fault_class: {self.fault_class}\n"
            f"error_signature: {self.error_signature}\n"
            f"root_cause: {self.root_cause}\n"
            f"winning_fix: {self.winning_fix}"
        )

    def to_dict(self, include_embedding: bool = False) -> dict[str, Any]:
        data = asdict(self)
        data["confidence_score"] = self.confidence_score
        if not include_embedding:
            data.pop("embedding", None)
        return data


@dataclass
class ScoredRunbook:
    runbook: Runbook
    similarity: float
    rank_score: float


def _should_quarantine(rb: Runbook) -> bool:
    """Quarantine fixes that repeatedly fail post-heal verification."""
    if rb.consecutive_failures >= 2:
        return True
    return rb.failure_count >= 2 and rb.failure_count > rb.success_count


def _extract_error_signature(record: dict[str, Any]) -> str:
    detection = record.get("detection") or {}
    reasons = [str(r) for r in (detection.get("reasons") or []) if r]
    fault_class = str(record.get("fault_class") or "")
    fault_name = str(record.get("fault_name") or "")
    service = str(record.get("service") or "")
    parts = [p for p in (fault_class, fault_name, service) if p]
    header = ":".join(parts) if parts else "unknown_fault"
    if reasons:
        return f"{header} | {'; '.join(reasons[:3])}"
    return header


def _extract_root_cause(record: dict[str, Any]) -> str:
    rca = record.get("rca") or {}
    diagnosis = rca.get("diagnosis") or {}
    reasoning = str(diagnosis.get("reasoning") or "").strip()
    if reasoning:
        return reasoning
    detection = record.get("detection") or {}
    reasons = [str(r) for r in (detection.get("reasons") or []) if r]
    if reasons:
        return "; ".join(reasons)
    return str(record.get("outcome") or "resolved incident")


def _extract_winning_fix(record: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    action = record.get("action") or {}
    name = str(action.get("action") or record.get("planned_action") or "").strip()
    params = dict(action.get("requested_settings") or {})
    return name, params


class KnowledgeBaseStore:
    """RAG runbook store with confidence scoring, quarantine, and promotion."""

    def __init__(
        self,
        sessions: sessionmaker[Session] | None = None,
        ollama_base_url: str = "",
        embed_model: str = "nomic-embed-text",
        promotion_threshold: int = DEFAULT_PROMOTION_THRESHOLD,
    ) -> None:
        self._sessions = sessions
        self._ollama_base_url = ollama_base_url
        self._embed_model = embed_model
        self._promotion_threshold = max(1, promotion_threshold)
        self._lock = threading.Lock()
        self._items: dict[str, Runbook] = {}

    def bind_sessions(self, sessions: sessionmaker[Session] | None) -> None:
        """Attach a SQLAlchemy sessionmaker once the DB is ready and load rows."""
        self._sessions = sessions
        if sessions is not None:
            self._load_from_db()

    def _load_from_db(self) -> None:
        if self._sessions is None:
            return
        session = self._sessions()
        try:
            rows = session.execute(select(KnowledgeRunbook)).scalars().all()
            with self._lock:
                for r in rows:
                    self._items[r.id] = Runbook(
                        id=r.id,
                        app_id=r.app_id,
                        incident_id=r.incident_id,
                        fault_class=r.fault_class,
                        error_signature=r.error_signature,
                        root_cause=r.root_cause,
                        winning_fix=r.winning_fix,
                        fix_params=dict(r.fix_params or {}),
                        source=r.source,
                        priority=r.priority,
                        success_count=r.success_count,
                        failure_count=r.failure_count,
                        consecutive_successes=r.consecutive_successes,
                        consecutive_failures=r.consecutive_failures,
                        quarantined=r.quarantined,
                        promoted=r.promoted,
                        embedding=list(r.embedding or []),
                        notes=r.notes,
                        created_at=r.created_at.isoformat() if r.created_at else _now_iso(),
                        updated_at=r.updated_at.isoformat() if r.updated_at else _now_iso(),
                    )
        except Exception as exc:
            logger.warning("knowledge base load failed", error=str(exc))
        finally:
            session.close()

    def _persist(self, rb: Runbook) -> None:
        if self._sessions is None:
            return
        session = self._sessions()
        try:
            row = session.get(KnowledgeRunbook, rb.id)
            if row is None:
                row = KnowledgeRunbook(id=rb.id)
                session.add(row)
            row.app_id = rb.app_id
            row.incident_id = rb.incident_id
            row.fault_class = rb.fault_class
            row.error_signature = rb.error_signature
            row.root_cause = rb.root_cause
            row.winning_fix = rb.winning_fix
            row.fix_params = dict(rb.fix_params)
            row.source = rb.source
            row.priority = rb.priority
            row.success_count = rb.success_count
            row.failure_count = rb.failure_count
            row.consecutive_successes = rb.consecutive_successes
            row.consecutive_failures = rb.consecutive_failures
            row.quarantined = rb.quarantined
            row.promoted = rb.promoted
            row.embedding = list(rb.embedding)
            row.notes = rb.notes
            session.commit()
        except Exception as exc:
            session.rollback()
            logger.warning("knowledge base persist failed", error=str(exc), runbook_id=rb.id)
        finally:
            session.close()

    def _delete_db(self, runbook_id: str) -> None:
        if self._sessions is None:
            return
        session = self._sessions()
        try:
            row = session.get(KnowledgeRunbook, runbook_id)
            if row is not None:
                session.delete(row)
                session.commit()
        except Exception as exc:
            session.rollback()
            logger.warning("knowledge base delete failed", error=str(exc), runbook_id=runbook_id)
        finally:
            session.close()

    def _embed(self, text: str) -> list[float]:
        return embed_text(
            text,
            ollama_base_url=self._ollama_base_url,
            model=self._embed_model,
        )

    def upsert_runbook(
        self,
        *,
        app_id: str,
        fault_class: str,
        error_signature: str,
        root_cause: str,
        winning_fix: str,
        fix_params: dict[str, Any] | None = None,
        source: str = "auto",
        priority: int | None = None,
        incident_id: str = "",
        notes: str = "",
    ) -> Runbook:
        """Insert a new runbook or reinforce an existing matching one."""
        resolved_priority = (
            priority
            if priority is not None
            else (HUMAN_OVERRIDE_PRIORITY if source == "human_override" else AUTO_PRIORITY)
        )
        now = _now_iso()

        with self._lock:
            existing: Runbook | None = None
            for rb in self._items.values():
                if (
                    rb.app_id == app_id
                    and rb.fault_class == fault_class
                    and rb.winning_fix == winning_fix
                    and rb.error_signature == error_signature
                ):
                    existing = rb
                    break

            if existing is not None:
                existing.success_count += 1
                existing.consecutive_successes += 1
                existing.consecutive_failures = 0
                existing.quarantined = False
                if source == "human_override":
                    existing.source = "human_override"
                    existing.priority = max(existing.priority, resolved_priority)
                if root_cause:
                    existing.root_cause = root_cause
                if fix_params:
                    existing.fix_params = dict(fix_params)
                if incident_id:
                    existing.incident_id = incident_id
                if notes:
                    existing.notes = notes
                if existing.consecutive_successes >= self._promotion_threshold:
                    existing.promoted = True
                existing.embedding = self._embed(existing.document_text())
                existing.updated_at = now
                target = existing
            else:
                rb = Runbook(
                    id=f"RB-{uuid.uuid4().hex[:8].upper()}",
                    app_id=app_id,
                    incident_id=incident_id,
                    fault_class=fault_class,
                    error_signature=error_signature,
                    root_cause=root_cause,
                    winning_fix=winning_fix,
                    fix_params=dict(fix_params or {}),
                    source=source,
                    priority=resolved_priority,
                    success_count=1,
                    failure_count=0,
                    consecutive_successes=1,
                    consecutive_failures=0,
                    quarantined=False,
                    promoted=self._promotion_threshold <= 1,
                    notes=notes,
                    created_at=now,
                    updated_at=now,
                )
                rb.embedding = self._embed(rb.document_text())
                self._items[rb.id] = rb
                target = rb

        self._persist(target)
        return target

    def generate_from_incident(self, record: dict[str, Any]) -> Runbook | None:
        """Post-resolution hook: extract signature, root cause, and fix into a runbook."""
        status = str(record.get("resolution_status") or record.get("status") or "")
        if status != "RESOLVED":
            return None

        app_id = str(record.get("app_id") or record.get("project") or "unknown")
        winning_fix, fix_params = _extract_winning_fix(record)
        if not winning_fix:
            applied_fix = record.get("applied_fix")
            if isinstance(applied_fix, str) and applied_fix.strip():
                winning_fix = applied_fix.strip()
        if not winning_fix:
            return None

        fault_class = str(record.get("fault_class") or "UNKNOWN")
        error_signature = _extract_error_signature(record)
        root_cause = _extract_root_cause(record)
        incident_id = str(record.get("incident_id") or "")

        rb = self.upsert_runbook(
            app_id=app_id,
            fault_class=fault_class,
            error_signature=error_signature,
            root_cause=root_cause,
            winning_fix=winning_fix,
            fix_params=fix_params,
            source="auto",
            incident_id=incident_id,
        )
        logger.info(
            "auto-runbook upserted",
            incident_id=incident_id,
            runbook_id=rb.id,
            app_id=app_id,
            winning_fix=winning_fix,
            promoted=rb.promoted,
        )
        return rb

    def record_human_override(
        self,
        record: dict[str, Any],
        *,
        manual_fix: str,
        root_cause: str = "",
        error_signature: str = "",
        notes: str = "",
        app_id: str | None = None,
    ) -> Runbook:
        """Save a human-verified manual fix as a high-priority runbook."""
        resolved_app = app_id or str(record.get("app_id") or record.get("project") or "unknown")
        fault_class = str(record.get("fault_class") or "UNKNOWN")
        sig = error_signature.strip() or _extract_error_signature(record)
        cause = root_cause.strip() or _extract_root_cause(record)
        incident_id = str(record.get("incident_id") or "")

        # Penalize the rejected AI fix if one was proposed/applied on this incident.
        rejected_fix, _ = _extract_winning_fix(record)
        if rejected_fix and rejected_fix != manual_fix:
            self.record_outcome(resolved_app, fault_class, rejected_fix, success=False)

        rb = self.upsert_runbook(
            app_id=resolved_app,
            fault_class=fault_class,
            error_signature=sig,
            root_cause=cause,
            winning_fix=manual_fix.strip(),
            source="human_override",
            priority=HUMAN_OVERRIDE_PRIORITY,
            incident_id=incident_id,
            notes=notes.strip(),
        )
        logger.info(
            "human override runbook saved",
            incident_id=incident_id,
            runbook_id=rb.id,
            app_id=resolved_app,
            manual_fix=manual_fix,
        )
        return rb

    def record_outcome(
        self,
        app_id: str,
        fault_class: str,
        winning_fix: str,
        *,
        success: bool,
    ) -> list[Runbook]:
        """Update confidence counters, quarantine failing fixes, or promote reliable ones."""
        updated: list[Runbook] = []
        now = _now_iso()
        with self._lock:
            for rb in self._items.values():
                if rb.app_id != app_id or rb.winning_fix != winning_fix:
                    continue
                if fault_class and rb.fault_class and rb.fault_class != fault_class:
                    continue
                if success:
                    rb.success_count += 1
                    rb.consecutive_successes += 1
                    rb.consecutive_failures = 0
                    if rb.quarantined and rb.consecutive_successes >= 2:
                        rb.quarantined = False
                    if (
                        not rb.quarantined
                        and rb.consecutive_successes >= self._promotion_threshold
                    ):
                        rb.promoted = True
                else:
                    rb.failure_count += 1
                    rb.consecutive_failures += 1
                    rb.consecutive_successes = 0
                    rb.promoted = False
                    if _should_quarantine(rb):
                        rb.quarantined = True
                rb.updated_at = now
                updated.append(rb)

        for rb in updated:
            self._persist(rb)
        return updated

    def is_promoted(self, app_id: str, fault_class: str, action_name: str) -> bool:
        """True if a non-quarantined runbook has earned autonomous promotion."""
        with self._lock:
            for rb in self._items.values():
                if (
                    rb.app_id == app_id
                    and rb.winning_fix == action_name
                    and (not fault_class or not rb.fault_class or rb.fault_class == fault_class)
                    and rb.promoted
                    and not rb.quarantined
                ):
                    return True
        return False

    def search(
        self,
        query: str,
        *,
        app_id: str | None = None,
        top_k: int = 5,
        include_quarantined: bool = False,
    ) -> list[ScoredRunbook]:
        """Retrieve runbooks ranked by vector similarity, confidence, and priority."""
        q_vec = self._embed(query)
        scored: list[ScoredRunbook] = []

        with self._lock:
            candidates = list(self._items.values())

        for rb in candidates:
            if app_id and rb.app_id != app_id:
                continue
            if rb.quarantined and not include_quarantined:
                continue
            sim = cosine_similarity(q_vec, rb.embedding)
            priority_boost = 0.25 if rb.priority >= HUMAN_OVERRIDE_PRIORITY else 0.0
            quarantine_penalty = -0.5 if rb.quarantined else 0.0
            # Weighted blend: vector similarity + reliability confidence + priority.
            rank_score = (
                (0.6 * max(sim, 0.0))
                + (0.4 * rb.confidence_score)
                + priority_boost
                + quarantine_penalty
            )
            scored.append(
                ScoredRunbook(
                    runbook=rb,
                    similarity=round(sim, 4),
                    rank_score=round(rank_score, 4),
                )
            )

        scored.sort(key=lambda item: item.rank_score, reverse=True)
        return scored[: max(1, top_k)]

    def list_runbooks(
        self,
        *,
        app_id: str | None = None,
        include_quarantined: bool = True,
        limit: int = 50,
    ) -> list[Runbook]:
        with self._lock:
            items = list(self._items.values())
        if app_id:
            items = [rb for rb in items if rb.app_id == app_id]
        if not include_quarantined:
            items = [rb for rb in items if not rb.quarantined]
        items.sort(
            key=lambda rb: (not rb.quarantined, rb.priority, rb.confidence_score, rb.updated_at),
            reverse=True,
        )
        return items[: max(1, limit)]

    def get(self, runbook_id: str) -> Runbook | None:
        with self._lock:
            return self._items.get(runbook_id)

    def delete(self, runbook_id: str) -> bool:
        with self._lock:
            removed = self._items.pop(runbook_id, None)
        if removed is None:
            return False
        self._delete_db(runbook_id)
        return True
