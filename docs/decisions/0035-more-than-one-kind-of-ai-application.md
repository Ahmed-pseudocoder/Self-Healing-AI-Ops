# ADR 0035 — More than one kind of AI application, one at a time

**Date:** 2026-12-08
**Status:** **Accepted** by the owner 2026-12-08.
- It amends ADR 0001, decision 1.
- It requests the `verification/` change that `AGENTS.md` requires asking for (decision 4a).

**Related:** ADR 0001, `docs/SECOND_TARGET.md`, `kavach/promscope.py` (`d84ba2c`), ADR 0036
(Fabric), ADR 0037 (Agent Zero).

## Context

ADR 0001 locked the system under management to **one** local docker-compose application, so every
repair could be measured in one semester. The application that was available was a RAG pipeline
(`Simple_RAG-Pipeline`), so every result so far is from one RAG app. `REPORT_DRAFT.md` §6 names that
"one workload" as the top threat to validity. The owner's goal (2026-12-08) is the project's
original one: self-healing for **AI applications**, not RAG alone.

**Kavach is less tied to RAG than its results suggest.**
- **Only one fault class is RAG-specific.** Of the catalogue's eight classes, only F06 (retrieval
  collapse) needs retrieval. F01, F02, F07 and F08, which are implemented, apply to any application
  that calls an LLM and keeps prompts and settings. So do F03, F05 and F09.
- **The loop is application-agnostic:** detect, LLM diagnosis, deterministic gate, bounded
  reversible repair, verify, roll back.

**The coupling is in five places:**

| # | Where | What ties it to one app |
|---|---|---|
| 1 | Configuration | The target is chosen by environment: the manifest mounted at `KAVACH_TARGET_PATH`, plus `KAVACH_TARGET_{HEALTH,CHAT,CONFIG}_URL` and `target_compose_project`. One target per Kavach process. |
| 2 | The target contract | `/healthz`, `/metrics` with `ragapp_*` names, `POST /v1/chat {question}→{answer}`, token-gated `GET`/`PUT /v1/admin/config` (`settings`, `config_hash`, `prompt_version`, prompt contents), prompts in the target's git. Kavach speaks only this. |
| 3 | `verification/fast.py` | A fast-set case passes only if `keyword_present and non_refusal and sources_block`. A non-RAG app has no sources block, so it would fail every case. |
| 4 | PromQL | `promscope` makes detector and evidence queries project-scopable, opt-in, and byte-identical when unset. `onboarding/baseline.py` and `onboarding/preflight.py` do not use it yet (`SECOND_TARGET.md` §4). |
| 5 | `infra/prometheus.yml` | Has one scrape job per target. |

## Decision

1. **ADR 0001 decision 1 is amended** from "one local docker-compose AI/RAG application" to "**one
   local docker-compose AI application at a time**, from an onboarded set". The set is:
   - `simple-rag`: a RAG pipeline, the existing target;
   - **Fabric**: a prompt pipeline (ADR 0036);
   - **Agent Zero**: a tool-using agent (ADR 0037).

   LightRAG stays onboarded for detection only and is paused (`SECOND_TARGET.md`).

2. **One active target at a time, selected by configuration.**
   - Measuring a target means pointing Kavach's environment at it and stopping the others.
   - Kavach does **not** become a fleet manager that runs several targets at once. That is not
     needed for the claim, which is "the same Kavach heals different kinds of AI application", and
     it would multiply the safety surface.

3. **Every target implements the same target contract** (Context, row 2).
   - **Differences between applications are absorbed inside each target,** as additions listed in
     that target's own ADR, the same rule as `PRD.md` §5.2. They do not go into Kavach.
   - **No Kavach reasoning, detection, decision or healing code goes into any target.**

4. **The only Kavach changes this ADR allows:**
   - **(a) `verification/`:** a fast-set case may declare `require_sources: false`.
     - The default is `true`, so `simple-rag` behaves byte-identically.
     - A target without retrieval sets it on every case, and its case then passes on
       `keyword_present and non_refusal`.
     - **This is the change to `verification/` that `AGENTS.md` requires asking for.**
   - **(b) PromQL scope in baseline and preflight:** `baseline.py` and `preflight.py` use `promscope`
     with the same opt-in. Unset, the expressions are byte-identical, and the existing test that
     asserts this is extended to cover them.
   - **(c) Fault classes per target:**
     - A target's manifest declares which fault classes apply to it, in a new `faults:` list (no
       such field exists today).
     - A detector for an undeclared class never claims on that target, and its injector refuses.
     - `simple-rag` declares all five implemented classes, so nothing changes for it.
   - **(d) Harness:** injectors and the bench take the active target's manifest. A class the target
     does not declare is refused, not attempted.

5. **Nothing else changes:**
   - **Unchanged:** `permit()`, the risk tiers, the modes, the approval flow, the RCA validator's
     ten rules, the action registry, and every action's inverse.
   - **No new action type** is added for any target. Each target is healed with the existing actions:
     `switch_llm_endpoint`, `rollback_config` and `rollback_prompt`.

6. **`simple-rag`'s measurements stay valid.**
   - Every change above defaults to current behaviour.
   - Each change ships with a test asserting that the default is byte-identical.
   - One 5-class smoke run on `simple-rag` before and after shows no regression.

## Rejected

- **Teach Kavach each application's own API and metric names.** That puts application knowledge
  into Kavach's detectors and executor, the exact code every number was measured with, and grows
  with every new app. `SECOND_TARGET.md` §2 rejected it for the same reason.
- **Run all targets at once.** It needs project scoping everywhere, the Prometheus queries are only
  part of that, and it adds cross-target interference to every measurement. It is not needed to show
  generality.
- **Build a non-RAG demo app ourselves.** A target must be a pre-existing application not written
  for this project (ADR 0002). An app written to suit Kavach would prove nothing.

## Consequences

- **The paper can claim** "the same control plane, unchanged, healed three different kinds of AI
  application", with each claim scoped to the classes that apply to it.
- **Per-target work is larger** than Kavach work: instrumentation, an admin config endpoint, a chat
  wrapper, a manifest and a fast set for each.
- **Switching targets is a manual, documented step** (environment and mounts, then restart the
  `api`), not a feature.
- **Each new target's bench is a separate result.** Its timings depend on its own architecture and
  baseline and are not pooled with `simple-rag`'s.

## Implemented (2026-12-08), not yet deployed

Decision 4, all four parts. Each default leaves `simple-rag` as it was.

- **(a)** `verification/fast.py`: a case may set `require_sources: false`. Keyword and
  non-refusal are still required. The flag appears in a stored record only when it is
  false. Fast sets live in Kavach (`PRD.md` §13), so a target cannot turn it on itself.
  Tests: `tests/test_fast_require_sources.py`.
- **(b)** `onboarding/baseline.py` (`capture(promql_project=...)`) and
  `onboarding/preflight.py` (`run(promql_project=...)`) scope their PromQL through
  `promscope`. `tests/test_promscope.py` now also covers the baseline snapshot and corpus
  queries, and checks what is actually sent.
- **(c)** The manifest takes `faults: [F01, ...]`. The loop evaluates only those detectors
  (`loop.declared_specs`).
  - **One change from the text above:** an absent `faults:` means every class. So
    `simple-rag`'s manifest needs no edit, instead of listing all five.
  - An empty list, a malformed code or a duplicate is rejected when the manifest loads.
- **(d)** `harness/inject.py inject` and `harness/report.py` refuse an undeclared class
  before injecting (`harness/faults/base.py: refuse_undeclared`).
  - `revert` and `status` are unchanged, so cleanup always works.
  - Tests: `tests/test_target_faults.py`.

**Amendment (2026-12-08), approved by the owner: decision 4 gains (e).**
- **(e) Prompt files by declared glob.** The manifest takes `prompt_files`, a glob relative to
  `versioned_paths.prompts`. The default is `*.txt`, `simple-rag`'s layout.
  - **Why:** Fabric keeps each prompt as `<pattern>/system.md`. Baseline capture and
    `rollback_prompt` handled only flat `*.txt` names, so F07 could not be measured on it.
  - **It touches `executor/`,** which `AGENTS.md` requires asking about. The owner approved it.
  - **With the default,** `rollback_prompt`'s path guard is the old one, unchanged: a bare
    `.txt` filename only.
  - **With a declared glob:**
    - The manifest refuses `..`, `**`, absolute paths, backslashes, drive letters and a
      wildcard extension.
    - The rollback accepts only a name that matches the glob component by component.
    - The name must still resolve to the same path once symlinks are followed.
  - **Baseline capture** names files by their path under the directory. It refuses a file
    that resolves outside it, which is stricter than before for every target.
  - Tests: `tests/test_prompt_files_pattern.py`.

**Still to do before decision 6 holds:** after the running bench, rebuild the `api` and do
the 5-class smoke run on `simple-rag`.

