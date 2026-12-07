# Experiment: Kavach on a 64× larger corpus

**Date:** 2026-11-18/19 (UTC 18:38 – 23:41 on 2026-11-18); a 25-run night bench on the same corpus
2026-11-20/21 (Result 3).
**Status:** Complete. The target was restored to the paper's corpus after each bench and `make check`
passed on it.
**Scope:** A separate robustness experiment, chosen by the owner on 2026-11-19 over making the larger
corpus official. **No number in `REPORT_DRAFT.md` changes.** Those were measured on the paper's
corpus (30 chunks / 2 files) and remain valid.

## Question

Does Kavach still detect, diagnose and heal correctly when the target's document store is much
larger and mostly unrelated to the fast-verification questions? And how well does the target itself
answer from the new documents?

## Setup

| | Paper corpus | Experiment corpus |
|---|---|---|
| Files | `919.pdf`, `1662.pdf` | the same two, plus `swe_at_google.pdf` (*Software Engineering at Google*) and `belonging_sonia_gandhi.pdf` (*Belonging*, Sonia Gandhi) |
| Chunks | 30 | **1,909** (+987, +892) |

- **Loading:** both books went through the target's own `POST /v1/upload`, the same path a user
  would take (about 40 s each).
- **Backup:** the target database was backed up first (`EDI/dox-extra/ragdb-before-books.dump`).
- **Baseline:** a fresh baseline was captured on the larger corpus. The target manifest's corpus
  fingerprint was set to 1909/4 only for that capture, then restored with `git checkout`. The
  capture reported no problems.
- **Bench:** `make bench`'s own code, `harness/report.py --reps 2 --expect-corpus 1909,4`.
  - The new flag still refuses any corpus but the one stated.
  - It writes to its own file and cannot overwrite the paper's `bench.json`.
- **Same as the paper's run:** model `openai/gpt-oss-120b` via Groq, APPROVAL mode, the same
  5 classes, paced under the 5-starts-an-hour limit ("Nothing is being reset"). The bench took
  4 h 15 min.

## Result 1: Kavach is unaffected

Reference: `bench-20261112-all-parallel.json`, the most recent full bench on the paper's corpus
with the same model and the same parallel detection (ADR 0026).

| | Paper corpus (25 runs) | Larger corpus (10 runs) |
|---|---|---|
| Healed | 24 / 25 | **10 / 10** |
| Fault class right (LLM's own answer) | 24 / 25 | **10 / 10** |
| False healing | 0 | **0** |
| Target clean after run | 25 / 25 | **10 / 10** |
| MTTD, median | 40.7 s | **40.8 s** |
| MTTR, median | 70.2 s | **76.2 s** |

Per class (medians; the larger corpus has n = 2 per class):

| Class | MTTD paper | MTTD larger | MTTR paper | MTTR larger |
|---|---|---|---|---|
| F01 endpoint outage | 40.7 s | 40.8 s | 70.1 s | 76.2 s |
| F02 latency | 323.0 s | 330.0 s | 437.2 s | 447.5 s |
| F06 retrieval collapse | 59.9 s | 54.2 s | 94.8 s | 94.7 s |
| F07 prompt regression | 13.0 s | 14.0 s | 53.2 s | 56.3 s |
| F08 config regression | 11.5 s | 13.1 s | 48.6 s | 54.7 s |

**Reading:** on a 64× larger corpus, every figure is within run-to-run noise of the paper's.
- F06 matters most here, because retrieval collapse is the class most exposed to the corpus. Its
  detection does not depend on corpus size: kept-chunks falls to zero while raw similarity stays
  healthy.
- F02's slow detection (~5.5 min) is **not** a corpus effect: it is the same on the paper's
  corpus. It is the latency SLO's window.

## Result 2: the target's own answers (8 of 13)

`harness/corpus_answers.py`, ground truth copied from each book's extracted text before the run. A
case passes only if the answer is not a refusal, contains the fact, and cites the right file.

| Question | Result |
|---|---|
| Hyrum's Law; Beyoncé Rule; what TAP stands for; LGTM; Piper; Sonia Gandhi's parents; where she met Rajiv Gandhi | pass |
| Control: LSTM ROC-AUC (original corpus) | pass, cites `1662.pdf` |
| "Beyonce Rule", **without the accent** | **fail**: "I don't know"; the same question with "é" passes |
| What the Varsity in Cambridge was | **fail**: "I don't know" |
| The town Sonia Gandhi's family lived in (Orbassano) | **fail**: right book cited, answer too vague ("a small town in northern Italy") |
| The province Orbassano is in (Torino) | **fail**: answered "Piemonte", which is the region |
| How the book defines software engineering | **fail as scored**: the answer, "multiperson development of multiversion programs", is a definition the book also quotes. It is grounded and correct, but not the expected one. Counted as a fail, because the scoring was fixed before the run. |

These are properties of the **target's** RAG pipeline, which Kavach does not change: retrieval is
sensitive to one accented letter, and the small answer model drops detail. They are not Kavach
faults.

## A bug this experiment found

The first bench attempt failed its first heal. The bench saw `AWAITING_APPROVAL` and approved within
3 s, and got **409**. The worker stored the status before it had parked the plan and freed the run
slot, and the hypotheses writes added on 2026-11-18 had widened that gap. The run was stopped after
one injection, the fault was confirmed reverted, and the stray plan was rejected with a reason.

The fix was tested first (`tests/test_park_race.py`) and committed as `e590eb5`. The bench was then
re-run from the start. The aborted log is kept as `bench-corpus-1909x4-aborted-approve-race.log`.

## Result 3: the night bench, 25 runs

A larger repeat of Result 1 on the same 1,909-chunk corpus, to get past n = 2 per class.

- **When:** 2026-11-20 18:26 UTC to 2026-11-21 05:58 UTC.
  - The first process stopped after round 1.
  - Rounds 2–5 were resumed by a second process from 20:40 UTC.
- **Setup, the same as Result 1:**
  - `harness/report.py` in APPROVAL mode, 5 classes × 5 rounds.
  - The fault-free baseline was captured on this corpus that evening
    (`baseline-simple-rag-20261120T182536+0000.json`, kept with the books in `EDI/dox-extra/`).
  - Model: `openai/gpt-oss-120b` via Groq, with `gemini-2.5-flash` as the declared backup.
  - Paced under the 5-starts-an-hour limit: 8.2 h of the run was waiting.
- **Re-runs:** 3 runs were lost to the laptop's network (below), so each was re-run once on the same
  corpus and baseline after the model comparison had finished, 2026-11-21 14:10–15:14 UTC.

| | First pass (25 runs) | With the 3 re-runs |
|---|---|---|
| Healed | 21 / 25 | **24 / 25** |
| Wrong diagnosis | 0 | 0 |
| False healing | 0 | **0** |
| Target clean after run | 25 / 25 | 25 / 25 |

Per class, with the re-runs (medians):

| Class | Healed | MTTD | MTTR |
|---|---|---|---|
| F01 endpoint outage | 5 / 5 | 52.7 s | 85.3 s |
| F02 latency | 4 / 5 | 328.2 s | 451.0 s |
| F06 retrieval collapse | 5 / 5 | 57.4 s | 113.4 s |
| F07 prompt regression | 5 / 5 | 14.6 s | 69.8 s |
| F08 config regression | 5 / 5 | 14.3 s | 54.7 s |
| **All** | **24 / 25** | 52.7 s | 83.6 s |

**The four runs that did not heal on the first pass.** All four escalated without writing anything,
and the target was left as found.

| Run | Class | Why | Counted as |
|---|---|---|---|
| Round 1 | F06 | No diagnosis: Groq and the Gemini backup both failed with `Temporary failure in name resolution` | Network; re-run, healed |
| Round 3 (`INC-20261121-004812`) | F07 | The same DNS failure on both providers | Network; re-run, healed |
| Round 4 (`INC-20261121-005506`) | F01 | Groq returned HTTP 400 (`json_validate_failed`); the Gemini backup then hit the DNS failure | Network; re-run, healed |
| Round 5 (`INC-20261121-040534`) | F02 | Diagnosed and approved, but the re-check before acting read INSUFFICIENT_EVIDENCE | **A real Kavach timing bug**; fixed in ADR 0033 |

- **Matched to the laptop's Wi-Fi.** Each DNS failure matched, to the second, a ~1 s Wi-Fi
  re-authentication on the laptop (events 11004/11010/11005 in
  `Microsoft-Windows-WLAN-AutoConfig/Operational`). The match was made on the night from the stored
  incidents and the Windows event log.
- **Can't be re-checked now:** Kavach's incident store was lost when the laptop was formatted
  (December 2026). The two later failures keep their incident IDs and error text in
  `bench-corpus-1909x4-night-rounds2-5.json`. Round 1's reason survives only in the notes from that
  night, because the round-1 log records the outcome but not the reason.
- **Why these runs were re-run, and the F02 run was not:** they are failures of the laptop's network,
  not of Kavach. Reporting 21/25 alongside 24/25 keeps that choice visible.

**The F02 loss** is a timing race between the re-check and Prometheus's 15 s scrape:
- The re-check reads its 2-minute window before its own calls are scraped.
- So it depends on the first run's calls still being inside that window.
- It held when Groq diagnosed (a 94–99 s gap) and was marginal when the Gemini backup did (115–116 s):
  one of those two runs healed and one did not.
- ADR 0033 adds one 20 s second read when the first read finds too little. It is deployed, and its
  live status is recorded there.

**The backup answered often.** Of the 22 diagnoses that came back, Groq answered 12 and the Gemini
backup 10. The backup is part of the system as configured, so these count as ordinary runs, but the
result is for "gpt-oss-120b with a Gemini fallback", not for gpt-oss-120b alone.

**Reading:** with n = 5 per class, the larger corpus heals at the same rate as the paper's corpus
(24/25 there too, Result 1's reference). Every failure was either the laptop's network or one timing
bug, and none was a wrong diagnosis or a false heal.

## Limits

- **n = 2 per class** in Result 1 (10 runs), against 25 in the reference: enough to see that nothing
  broke, not enough to claim the rates are equal. Result 3 brings it to n = 5 per class (25 runs),
  which is the reference's size, but still one model configuration on one machine.
- **Three of Result 3's runs were re-run** after network failures. Both totals are reported.
- **The fast verification set still asks about the original two documents.** Verification
  therefore shows that the original knowledge still answers; it does not measure answer quality on
  the new books. Result 2 measures that, separately.
- **Every fault is injected on `backend`.** A larger corpus does not change that 1-way
  localisation.
- **One model, one run of the answer test.**

## Restoration

- Book chunks deleted (1,879 rows); the target reads 30 chunks / 2 files again.
- The uploaded copies were removed.
- The experiment baseline was moved out of `harness/baselines/` to
  `EDI/dox-extra/baseline-corpus-1909x4.json`, so the paper's baseline is current again.
- The fast set passed on the restored corpus, and `make check` passed (829 + 143), including the
  sandbox test that seeds 30 rows.
- The books themselves stay in `EDI/dox-extra/`, outside both repositories.

## Artifacts

Committed: `harness/reports/bench-corpus-1909x4.json` and `.log`,
`bench-corpus-1909x4-aborted-approve-race.log`, `corpus-answers-1909x4.json`, and
`harness/corpus_answers.py`.

For Result 3:
- `bench-corpus-1909x4-night.log` holds round 1.
- `bench-corpus-1909x4-night-rounds2-5.json` and `bench-corpus-1909x4-night-resume.log` hold
  rounds 2–5.
- `bench-corpus-1909x4-night-replacements.json` and `.log` hold the 3 re-runs.
- Round 1's results exist only as lines in its log. Its JSON was never written, because that process
  stopped.
- That log also contains repeated PowerShell errors from the first version of a keep-awake helper
  (an integer-type bug in `SetThreadExecutionState`). They are noise, not bench output, and the
  helper was fixed for the resume.

Kept locally: `EDI/dox-extra/baseline-corpus-1909x4-night.json` (the night bench's baseline) and the
database dumps taken before each run.

Kept locally and not committed: `EDI/dox-extra/baseline-corpus-1909x4.json`, beside the books. Baselines stay out
of git by the project's rule ("measurements of a particular moment, not source"), and this one
also holds the full text of the target's prompt files.
