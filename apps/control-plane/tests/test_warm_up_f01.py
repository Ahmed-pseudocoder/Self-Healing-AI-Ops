"""F01's warm-up outlasts the 2m window when the ratio has not crossed.

Fabric refuses instantly, so six rounds took seconds and the pre-injection
healthy calls kept the error ratio under 0.50 (2026-12-08). The first six
rounds stay as they were, so simple-rag's timing is unchanged.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import harness.kavach_baseline as kb  # noqa: E402
from kavach.verification import fast  # noqa: E402


class Clock:
    def __init__(self) -> None:
        self.t = 0.0
        self.slept = 0

    def time(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.slept += 1
        self.t += s


def run(monkeypatch: pytest.MonkeyPatch, ratios: list[float]) -> tuple[int, Clock]:
    clock = Clock()
    rounds = []

    def fast_run(*_: Any, **__: Any) -> None:
        rounds.append(1)
        clock.t += 1.0  # instant refusals: a round is ~1 s

    monkeypatch.setattr(kb, "time", clock)
    monkeypatch.setattr(fast, "run", fast_run)
    seq = iter(ratios)
    monkeypatch.setattr(kb, "promql", lambda _q: next(seq, 0.0))
    kb.warm_up_f01(None)  # type: ignore[arg-type]
    return len(rounds), clock


def test_crossing_within_six_rounds_is_timed_as_before(monkeypatch: pytest.MonkeyPatch) -> None:
    n, clock = run(monkeypatch, [0.1, 0.6])
    assert (n, clock.slept) == (2, 0)


def test_no_crossing_keeps_loading_until_the_window_has_turned_over(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    n, clock = run(monkeypatch, [0.3] * 1000)
    assert clock.t >= 150.0
    assert n > 6


def test_crossing_after_six_rounds_stops_there(monkeypatch: pytest.MonkeyPatch) -> None:
    n, clock = run(monkeypatch, [0.3] * 9 + [0.7])
    assert n == 10
    assert clock.t < 150.0
