"""The bench paces under the circuit breaker as well as the hourly limit.

At one incident per heal, five heals fit in an hour, so a single-class bench
could open the breaker (3 heals of one class in 30 min) and score permit()'s
refusal as Kavach missing a fault (code review, 2026-12-08).
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import harness.report as report  # noqa: E402


class Clock:
    def __init__(self) -> None:
        self.t = 100_000.0

    def time(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.t += s


def test_a_fourth_heal_of_one_class_waits_for_the_breaker_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    monkeypatch.setattr("harness.report.time.time", clock.time)
    monkeypatch.setattr("harness.report.time.sleep", clock.sleep)
    pacer = report.Pacer()
    for _ in range(3):
        assert pacer.wait_for(1, "F02") == 0
        pacer.spend(1, "F02")
        clock.t += 60

    assert pacer.wait_for(1, "F07") == 0, "another class is not held back"
    waited = pacer.wait_for(1, "F02")
    assert waited >= report.BREAKER_WINDOW_S - 3 * 60
    assert len(pacer.heals["F02"]) < report.HEALS_PER_CLASS
