"""Probe candidate fast-set cases on a HEALTHY target before any fault is injected.

ADR 0037 step 0: a case qualifies only if its answer carries the expected
keyword, without a refusal, in at least 19 of 20 runs. Agent Zero is benched
only if three cases qualify; otherwise that is the recorded result (AGENTS.md:
a measurement that fails is the result, the bar is not lowered).

Scored with Kavach's own rule (`fast.py`): lower-cased substring match for the
keyword, and the candidate file's `refusal_markers`. Rounds are interleaved
(every case once per round) so a slow period hits all cases alike.

    python harness/probe_fast_cases.py CANDIDATES.yaml --runs 20 \
        --target http://localhost:8000 --out harness/reports/agent-zero-probe.json
"""
from __future__ import annotations

import argparse
import json
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

import yaml

PASS_BAR = 19


def ask(target: str, question: str, timeout_s: float) -> tuple[str, str]:
    """(answer, error). One of them is empty."""
    req = urllib.request.Request(
        target.rstrip("/") + "/v1/chat",
        data=json.dumps({"question": question}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as r:
            return str(json.loads(r.read()).get("answer") or ""), ""
    except urllib.error.HTTPError as exc:
        return "", f"HTTP {exc.code}: {exc.read()[:200]!r}"
    except Exception as exc:
        return "", f"{type(exc).__name__}: {exc}"


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("candidates")
    p.add_argument("--runs", type=int, default=20)
    p.add_argument("--target", default="http://localhost:8000")
    p.add_argument("--timeout", type=float, default=240.0)
    p.add_argument("--out", required=True)
    a = p.parse_args()

    doc = yaml.safe_load(Path(a.candidates).read_text(encoding="utf-8"))
    markers = [m.lower() for m in doc["refusal_markers"]]
    cases = doc["cases"]
    rows: list[dict[str, object]] = []
    out = Path(a.out)

    def save() -> None:
        summary = {}
        for c in cases:
            mine = [r for r in rows if r["id"] == c["id"]]
            passed = sum(1 for r in mine if r["passed"])
            lat = [float(r["latency_s"]) for r in mine]  # type: ignore[arg-type]
            summary[c["id"]] = {
                "keyword": c["expected_keyword"], "runs": len(mine), "passed": passed,
                "qualifies": len(mine) >= a.runs and passed >= PASS_BAR,
                "mean_s": round(sum(lat) / len(lat), 1) if lat else None,
                "max_s": round(max(lat), 1) if lat else None,
            }
        out.write_text(json.dumps({
            "at": datetime.now(UTC).isoformat(timespec="seconds"),
            "target": a.target, "runs_per_case": a.runs, "pass_bar": PASS_BAR,
            "summary": summary, "rows": rows}, indent=2), encoding="utf-8")

    for rnd in range(1, a.runs + 1):
        for c in cases:
            t0 = time.perf_counter()
            answer, error = ask(a.target, c["question"], a.timeout)
            low = answer.lower()
            kw = str(c["expected_keyword"]).lower() in low
            refused = any(m in low for m in markers)
            row = {"round": rnd, "id": c["id"], "passed": bool(answer) and kw and not refused,
                   "keyword": kw, "refused": refused, "error": error,
                   "latency_s": round(time.perf_counter() - t0, 1), "answer": answer[:400]}
            rows.append(row)
            print(f"r{rnd:02d} {c['id']} pass={row['passed']} kw={kw} refused={refused} "
                  f"{row['latency_s']}s {error[:80]}", flush=True)
            save()  # ponytail: rewrite per row; a crash keeps every finished run

    qualified = [k for k, v in json.loads(out.read_text())["summary"].items() if v["qualifies"]]
    print(f"QUALIFIED {len(qualified)}: {qualified}")
    return 0 if len(qualified) >= 3 else 1


if __name__ == "__main__":
    raise SystemExit(main())
