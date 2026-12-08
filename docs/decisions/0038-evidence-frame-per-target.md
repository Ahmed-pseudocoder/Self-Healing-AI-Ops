# ADR 0038 — The RCA evidence frame, validator and prompt, per target

**Date:** 2026-12-08
**Status:** **Accepted** by the owner 2026-12-08 (option A; validator "scope to declaration";
service names "from the manifest"). It depends on ADR 0035 and ADR 0036.

## Context

The first live run against Fabric (Victus, 2026-12-08, F08 `max_tokens` 0 → 2) was detected
correctly and then escalated. The model answered `INSUFFICIENT_EVIDENCE` at 0.88. Reading the
stored incident showed that the answer was honest. Four parts of the loop still described
simple-rag, whatever the target:

1. **The runner.** `api/runner.py` hardcoded simple-rag's fast set, and the project name defaulted
   to `simple-rag`. The loop therefore read simple-rag's baseline and asked simple-rag's questions.
2. **The evidence frame.** `rca/evidence.py` showed simple-rag's expectations: a 30-chunk corpus,
   `919.pdf` and `1662.pdf`, retrieval similarity, a database pool, and the services
   `backend, db, frontend`. Against Fabric these were contradictions or `NO DATA`.
3. **The validator.**
   - Check 9 demanded a captured `rerank_threshold` for every class, and Fabric has none.
   - Check 10 demanded a non-empty corpus, and Fabric has 0 chunks by design.
   - Even a correct diagnosis would have been refused.
4. **The service name and the prompt.**
   - Every detector names the application `backend`, and `permit()` refuses a service the manifest
     does not declare. Fabric's service is `fabric`.
   - The RCA prompt's F07 and F08 rules require "grounding INTACT", and Fabric has no grounding
     signals.

## Decision

**A manifest may declare `evidence:` (optional).** It holds:
- `application_service`, which must be a declared service;
- `application_note`;
- `retrieval`;
- `metrics`, mapping each metric name to its healthy expectation (names drawn from
  `METRIC_QUERIES`);
- `config_keys`, at most six, because EV-C07 and EV-C08 are fixed ids that the prompt names;
- `fast_case_expected`, `fast_case_note`, `health_expected` and `log_container`.

**When `evidence:` is absent, the frame is simple-rag's, byte for byte.** This is proven against
the pre-change code on the same stubbed inputs: 23 items, identical render. The test
`test_simple_rag_frame_is_byte_identical` pins it to `tests/data/simple_rag_frame.txt`.
simple-rag's manifest is not edited.

**The runner reads the manifest for:**
- the project name, which selects the baseline;
- the fast set;
- when `evidence:` is declared, the service list (`manifest.services`, the list `permit()` checks),
  the corpus fingerprint, and the prompt.

**Validator (ADR 0038 checks).** Both checks fall back to the original rule for any frame that does
not carry the declared facts, which includes every hand-built test frame.
- **Check 9** requires the known-good that the *repair* writes:
  - rerank for F06;
  - prompt digests for F07;
  - captured settings for the rest.
- **Check 10:**
  - a target declaring 0 chunks must report exactly 0, so a corpus appearing on it is refused;
  - every other target keeps "non-empty".

**Service.** The loop relabels the detectors' `backend` to the manifest's `application_service`.
The default `backend` makes this a no-op for simple-rag.

**Prompt.**
- `retrieval: false` selects `llm/prompts/diagnose_no_retrieval.txt`. It is generated from
  `diagnose.txt` by exact replacements that remove signal 2 (grounding), F05, F06, and the retrieval
  clauses of the F01, F02, F07 and F08 rules.
- `diagnose.txt` is unchanged.

## Consequences

- **The prompt differs between targets.** A paper must say so and show the diff. The classes
  Fabric declares (F01, F02, F07, F08) are separated by the same signals minus grounding.
- **simple-rag records gain one key.** Incident payloads now record `known_good` in the frame
  dict. Nothing the model reads changes.
- **Agent Zero (ADR 0037) will declare its own `evidence:` the same way.**

## Amendment (2026-12-08): F02's floor follows the target's SLO

- **The gap:** the F02 detector's floor was hardcoded at 8 s, which is 2 × `simple-rag`'s
  declared 4.0 s `llm_latency_p95`. Fabric declares 10.0 s and its healthy p95 at baseline was
  6.9 s, so the gap to a false F02 was 1.1 s.
- **The change:**
  - The runner passes the manifest's `llm_latency_p95` threshold to the loop, the loop puts it in
    `Signals`, and the detector's `collect` carries it to `evaluate`.
  - The floor is 2 × that value, per PRD §6. Absent, the floor is 8.0 s as before.
- **simple-rag:** it declares 4.0 s, so its floor is 8.0 s and its evidence wording
  `> 8.0s (2 x the declared 4.0s SLO)` is byte-identical. `tests/test_f02_detection.py` pins both.
