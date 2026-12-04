"""Adaptive rolling baselines per `app_id` for latency, error rate, and health.

Uses Welford's online variance algorithm and an exponentially weighted moving
average (EWMA) so anomaly detection adapts to each application's normal
behavior rather than relying solely on static global thresholds.
"""

from __future__ import annotations

import math
import threading
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from typing import Any

import structlog
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from kavach.db.models import AdaptiveBaseline

logger = structlog.get_logger(__name__)

EWMA_ALPHA = 0.25
MIN_SAMPLES_FOR_ANOMALY = 3
DEFAULT_Z_THRESHOLD = 3.0


def _now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


@dataclass
class RollingStat:
    """Online mean, variance (Welford), and EWMA for one scalar metric."""

    mean: float = 0.0
    m2: float = 0.0
    ewma: float = 0.0

    def update(self, value: float, count: int, alpha: float = EWMA_ALPHA) -> None:
        if count <= 1:
            self.mean = value
            self.m2 = 0.0
            self.ewma = value
            return
        delta = value - self.mean
        self.mean += delta / count
        delta2 = value - self.mean
        self.m2 += delta * delta2
        self.ewma = (alpha * value) + ((1.0 - alpha) * self.ewma)

    def stddev(self, count: int) -> float:
        if count < 2:
            return 0.0
        return math.sqrt(max(0.0, self.m2 / (count - 1)))

    def z_score(self, value: float, count: int) -> float:
        sd = self.stddev(count)
        if sd <= 1e-9:
            return 0.0
        return (value - self.mean) / sd


@dataclass
class AppBaseline:
    app_id: str
    sample_count: int = 0
    latency_s: RollingStat = field(default_factory=RollingStat)
    error_rate: RollingStat = field(default_factory=RollingStat)
    health_score: RollingStat = field(default_factory=lambda: RollingStat(mean=1.0, ewma=1.0))
    updated_at: str = field(default_factory=_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return {
            "app_id": self.app_id,
            "sample_count": self.sample_count,
            "latency_s": {
                **asdict(self.latency_s),
                "stddev": round(self.latency_s.stddev(self.sample_count), 4),
            },
            "error_rate": {
                **asdict(self.error_rate),
                "stddev": round(self.error_rate.stddev(self.sample_count), 4),
            },
            "health_score": {
                **asdict(self.health_score),
                "stddev": round(self.health_score.stddev(self.sample_count), 4),
            },
            "updated_at": self.updated_at,
        }


@dataclass(frozen=True)
class AnomalyReport:
    app_id: str
    anomalous: bool
    reasons: list[str]
    z_scores: dict[str, float]


class AdaptiveBaselineTracker:
    """Maintains per-`app_id` rolling baselines with Postgres persistence."""

    def __init__(
        self,
        sessions: sessionmaker[Session] | None = None,
        min_samples: int = MIN_SAMPLES_FOR_ANOMALY,
        z_threshold: float = DEFAULT_Z_THRESHOLD,
    ) -> None:
        self._sessions = sessions
        self._min_samples = max(2, min_samples)
        self._z_threshold = z_threshold
        self._lock = threading.Lock()
        self._baselines: dict[str, AppBaseline] = {}

    def bind_sessions(self, sessions: sessionmaker[Session] | None) -> None:
        self._sessions = sessions
        if sessions is not None:
            self._load_from_db()

    def _load_from_db(self) -> None:
        if self._sessions is None:
            return
        session = self._sessions()
        try:
            rows = session.execute(select(AdaptiveBaseline)).scalars().all()
            with self._lock:
                for r in rows:
                    self._baselines[r.app_id] = AppBaseline(
                        app_id=r.app_id,
                        sample_count=r.sample_count,
                        latency_s=RollingStat(r.latency_mean, r.latency_m2, r.latency_ewma),
                        error_rate=RollingStat(
                            r.error_rate_mean, r.error_rate_m2, r.error_rate_ewma
                        ),
                        health_score=RollingStat(
                            r.health_score_mean, r.health_score_m2, r.health_score_ewma
                        ),
                        updated_at=r.updated_at.isoformat() if r.updated_at else _now_iso(),
                    )
        except Exception as exc:
            logger.warning("adaptive baseline load failed", error=str(exc))
        finally:
            session.close()

    def _persist(self, bl: AppBaseline) -> None:
        if self._sessions is None:
            return
        session = self._sessions()
        try:
            row = session.get(AdaptiveBaseline, bl.app_id)
            if row is None:
                row = AdaptiveBaseline(app_id=bl.app_id)
                session.add(row)
            row.sample_count = bl.sample_count
            row.latency_mean = bl.latency_s.mean
            row.latency_m2 = bl.latency_s.m2
            row.latency_ewma = bl.latency_s.ewma
            row.error_rate_mean = bl.error_rate.mean
            row.error_rate_m2 = bl.error_rate.m2
            row.error_rate_ewma = bl.error_rate.ewma
            row.health_score_mean = bl.health_score.mean
            row.health_score_m2 = bl.health_score.m2
            row.health_score_ewma = bl.health_score.ewma
            session.commit()
        except Exception as exc:
            session.rollback()
            logger.warning("adaptive baseline persist failed", error=str(exc), app_id=bl.app_id)
        finally:
            session.close()

    def update(
        self,
        app_id: str,
        *,
        latency_s: float,
        error_rate: float,
        health_score: float,
    ) -> AppBaseline:
        """Record one healthy/stabilized observation into `app_id`'s rolling baseline."""
        with self._lock:
            bl = self._baselines.get(app_id)
            if bl is None:
                bl = AppBaseline(app_id=app_id)
                self._baselines[app_id] = bl
            bl.sample_count += 1
            n = bl.sample_count
            bl.latency_s.update(float(latency_s), n)
            bl.error_rate.update(float(error_rate), n)
            bl.health_score.update(float(health_score), n)
            bl.updated_at = _now_iso()
        self._persist(bl)
        return bl

    def get(self, app_id: str) -> AppBaseline | None:
        with self._lock:
            return self._baselines.get(app_id)

    def check_anomaly(
        self,
        app_id: str,
        *,
        latency_s: float | None = None,
        error_rate: float | None = None,
        health_score: float | None = None,
    ) -> AnomalyReport:
        """Compare live observations against `app_id`'s rolling baseline."""
        with self._lock:
            bl = self._baselines.get(app_id)
            if bl is None or bl.sample_count < self._min_samples:
                return AnomalyReport(app_id=app_id, anomalous=False, reasons=[], z_scores={})

            n = bl.sample_count
            reasons: list[str] = []
            z_scores: dict[str, float] = {}

            if latency_s is not None:
                z = bl.latency_s.z_score(latency_s, n)
                z_scores["latency_s"] = round(z, 3)
                if z > self._z_threshold or (
                    bl.latency_s.ewma > 0 and latency_s > bl.latency_s.ewma * 2.5
                ):
                    reasons.append(
                        f"latency {latency_s:.2f}s exceeds {app_id} baseline "
                        f"(mean={bl.latency_s.mean:.2f}s, ewma={bl.latency_s.ewma:.2f}s, z={z:.2f})"
                    )

            if error_rate is not None:
                z = bl.error_rate.z_score(error_rate, n)
                z_scores["error_rate"] = round(z, 3)
                if z > self._z_threshold or (error_rate > max(0.05, bl.error_rate.ewma + 0.15)):
                    reasons.append(
                        f"error_rate {error_rate:.3f} exceeds {app_id} baseline "
                        f"(mean={bl.error_rate.mean:.3f}, ewma={bl.error_rate.ewma:.3f}, z={z:.2f})"
                    )

            if health_score is not None:
                z = bl.health_score.z_score(health_score, n)
                z_scores["health_score"] = round(z, 3)
                if z < -self._z_threshold or (
                    health_score < max(0.0, bl.health_score.ewma - 0.25)
                ):
                    reasons.append(
                        f"health_score {health_score:.2f} below {app_id} baseline "
                        f"(mean={bl.health_score.mean:.2f}, "
                        f"ewma={bl.health_score.ewma:.2f}, z={z:.2f})"
                    )

            return AnomalyReport(
                app_id=app_id,
                anomalous=bool(reasons),
                reasons=reasons,
                z_scores=z_scores,
            )
