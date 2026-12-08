# ADR 0033 — One second read when the first finds too little

**Date:** 2026-11-21
**Status:** Accepted by the owner 2026-11-21 ("write fix now, deploy later"). Merged in PR #3 (`2c0ceb4`) and **deployed 2026-11-21** after the night bench's replacement runs, so those runs measured the same code as the runs they replace. **Observed firing live on 2026-12-07: 6 of 6 delayed-approval F02 runs**, all healed; see "Second bench".
Tests: `tests/test_f02_loop.py` §4 (4). Against the loop without this change, the night-bench case and the fail-closed case fail; the two "does not wait" cases pass either way, as they should.
**Related:** [ADR 0026](0026-detection-asks-the-fast-set-at-once-verification-does-not.md)

## Context

In the larger-corpus night bench (2026-11-20/21, round 5, F02), the model
diagnosed F02 correctly and the validator approved the failover. Before acting
on an approved plan, the loop detects again. That second detection returned
INSUFFICIENT_EVIDENCE on "0.0 generation calls completed in the window", and
Kavach escalated without acting. It failed safe, but a correct heal was lost.

F02's detector needs at least one completed generation in its 2-minute window
(`latency_degradation.py`, `min_generations`), because a slow call is only
counted when it ends. Prometheus reads it from the target every 15s
(`infra/prometheus.yml`). In that run:

| UTC | |
|---|---|
| 04:05:09 | first run's fast set ends (3 calls, ~85s each, ADR 0026) |
| 04:05:34 | plan approved; the re-check starts its own fast set |
| 04:07:05 | re-check reads Prometheus. Its own 3 calls end now, unscraped. The first run's are ~116s old, and the sample before them has left the window: `increase(...[2m])` = 0 |
| 04:07:30 | the re-check's calls appear in Prometheus |

The gap between the two reads decides it. Across the four F02 runs of that
bench it was 94s and 99s when Groq diagnosed (healed), and 115s and 116s when
the Gemini backup did, after Groq failed (one healed, one lost). The same ~85s
fast set appears on the paper corpus (82–86s on 2026-11-12), so the larger
corpus is not the cause: the margin was always thin.

## Decision

Detection reads its signals once, as before. If that read is
INSUFFICIENT_EVIDENCE **and** the fast set failed, the loop waits
`SECOND_READ_AFTER_S` (20s: the 15s scrape interval plus 5s for the scrape to
land) and reads once more. The second read is the verdict. The first is kept
in the incident as `detection.first_read`, and the wait is announced on the
event stream as a `detect` `info` event.

- **Only then.** A run that detects at once (F07, F08: ~14s) or a passing fast
  set never waits, so the <30s MTTD target is not touched for them.
- **Once.** A second INSUFFICIENT_EVIDENCE escalates exactly as before.
- **Same rules.** The second read goes through the same `run_all`, with the
  same fast-set result. It cannot make a failing set healthy, and if two
  detectors claim on it, it escalates. Note what this does include: a first
  read that was ambiguous (two claims) also gets the second read, and if only
  one detector claims on that read, the loop proceeds on it, exactly as it
  would had that been the first read. Nothing is decided on the first read's
  evidence plus the second's; each read stands alone.

## Rejected

- **Always wait.** It would add 20s to every detection, and push F07 and F08
  from ~14s to ~34s, past the 30s target.
- **A longer window.** `latency_degradation.py` already explains why 2m and not
  5m: residue from an earlier slowdown would be blamed on a later F07 or F08.

## Consequences

- An undiagnosed failing run escalates ~20s later than before.
- The second read can end only in a single claimed fault or an escalation. The
  fast set is not re-run, and a failing set can never produce NO_FAULT
  (`run_all`), so the wait cannot talk the loop into calling a broken system
  healthy.
- **To prove before claiming it works:** a fresh F02 bench after deploying,
  ideally with the backup provider forced, so that the 115s gap is the normal
  case rather than a coincidence.

## Measured after deploying (2026-11-21)

**The bench.**
- Three F02 runs on the paper corpus, with `gpt-oss-120b` via Groq.
- Run with `harness/report.py --approve-after 45`: the bench waits 45 s before approving, as an
  operator would, instead of approving within 3 s.
- Output: `harness/reports/bench-f02-second-read.json` and `.log`.

**Results.**

| Run | Result | Did the second read fire? |
|---|---|---|
| 1 | No diagnosis; escalated safely. Groq's connection was cut and the Gemini backup's DNS lookup failed, matching Wi-Fi disconnects at 15:37–15:38 UTC | n/a |
| 2 | Healed, MTTR 502.9 s (includes the 45 s wait) | No (`detection.first_read` absent) |
| 3 | Healed, MTTR 568.9 s | No |

**The prediction was wrong.** The 45 s delay was meant to push the gap past ~115 s, so that the old
code would have lost every run and the fix would have had to fire. It did not fire, because the
re-check found enough evidence on its first read.

Prometheus shows why. In run 2, the re-check's **own** three calls were scraped before detection
read the window:
- the counter rose by 3 in the scrape just before the read;
- `increase(...[2m])` read 3.4 at that moment.

Detection reads a few seconds after its fast-set calls end. Whenever a 15 s scrape lands in that
interval, the re-check sees its own calls, and the earlier run's calls are not needed.

**What the race really is.** The re-check needs one of two things:
1. a scrape landing between its own calls ending and its read, or
2. the earlier run's calls still being inside the window.

The approval delay removes (2) and leaves (1) to the scrape's timing. So the old code does not lose
every delayed run; it loses the runs where that timing falls badly. This also corrects a claim made in
the conversation of 2026-11-21: a human approval delay does **not** make the old code fail every time.

**Status of the evidence.**
- **The fix's logic:** proved by the four tests (§4 of `tests/test_f02_loop.py`).
- **The fix is harmless on the normal path:** both healed runs went through it.
- **It has not been seen firing live.** That needs a run where the scrape timing falls badly. Its
  probability per run has not been measured: an estimate of one-third to one-half was given in the
  conversation, but it is a guess.
- **To observe it:** more delayed-approval F02 runs (`--approve-after`), checking each approved
  incident for `detection.first_read`.

## Second bench (2026-12-07): the second read fired in 6 of 6

**The bench.**
- Six F02 runs on the paper corpus (30 chunks), `gpt-oss-120b` via Groq.
- `harness/report.py --reps 6 --approve-after 45`, the same method as the first bench.
- Output: `harness/reports/bench-f02-second-read-2.json` and `.log`.

**Results.**

| | |
|---|---|
| Healed | 6/6, MTTR 494.5–499.4 s (includes the 45 s wait) |
| False heals | 0/6 |
| Model's diagnosis | F02 → `switch_llm_endpoint` in 6/6 |
| Second read fired | **6/6** |

**How "fired" was checked.** Each resolved incident's stored payload was read from
Postgres. All six hold `detection.first_read` with verdict `INSUFFICIENT_EVIDENCE`, and
every one gives the reason seen in the night bench: "0.0 generation calls completed in
the window". The second read, 20 s later, found the evidence and the heal went ahead.
Without this change each of these six runs would have escalated without acting: the
night bench's failure, reproduced six times and recovered six times.

**What this changes.**
- The fix is now seen working live, not only in tests.
- With a 45 s approval delay the race was lost on the first read every time here,
  against 0 of 2 on 2026-11-21. Why the two days differ has **not** been
  investigated. The 2026-11-21 incidents cannot be re-read: that database was lost
  when the laptop was formatted, so that "No" rests on the check made at the time.
- So the first bench's conclusion, "the old code loses only when the scrape timing
  falls badly", still holds as a description, but how often that happens is clearly
  not small under a delayed approval. The guess of one-third to one-half was too low
  for this day.

**Correction.** A status message on 2026-12-08 reported the fix firing 0 of 6. No
check had been made when that was written, and the first check afterwards queried a
wrong API path and got a 404. The database read above is the measurement.
