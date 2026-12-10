# ADR 0036 — Fabric as a target: a prompt-pipeline application

**Date:** 2026-12-08
**Status:** **Accepted** by the owner 2026-12-08. It depends on ADR 0035.

## Context

ADR 0035 opens Kavach to more than one kind of AI application. Fabric is the first non-RAG
candidate. It was chosen over Vanna, which is partly RAG, and it comes before Agent Zero (ADR 0037),
which is heavier.

**What it is.**
- **Project:** `danielmiessler/fabric`, MIT licence. Checked out at `a736c06` (v1.4.594, 2026-12-06)
  in `EDI/targets/fabric`.
- **Language:** Go.
- **Pre-existing and widely used:** it was not written for this project (ADR 0002).
- **How it works:** it applies "patterns" to text, with summarize, extract and rewrite among its 268.
  Each pattern is a prompt held in the repository as `data/patterns/<name>/system.md`.
- **REST server:** started with `fabric --serve`. It has `POST /chat`, pattern CRUD and apply, and
  `/config`, with an `X-API-Key` header for auth.
- **No retrieval at all.**

**Checked in its code (2026-12-08):**

| Contract need | In Fabric | Gap |
|---|---|---|
| LLM endpoint we can redirect (F01, F02) | Ollama plugin reads `OLLAMA_API_URL` | None: point it at a Toxiproxy listener |
| Bounded LLM timeout (F02) | `ApiHttpTimeout`, default **20m**, settable by configuration | Set it to ~30 s by configuration, as `PRD.md` §5.2 #5 did by code for `simple-rag` |
| Prompts in git (F07) | 268 `system.md` files. The served directory can be set (`CUSTOM_PATTERNS_DIRECTORY`) | Serve the patterns from the git working tree |
| Runtime settings (F08) | `/config/update` manages **API keys only**. Model, vendor and temperature are per request | **Missing**: needs the admin config endpoint |
| `/healthz`, `/metrics`, `POST /v1/chat` | None of them | **Missing** |
| Docker | `scripts/docker/Dockerfile`: Go build, Alpine runtime | Reuse it |

## Decision

Fabric is onboarded as a target for **F01, F02, F07 and F08**.
- **F06** does not apply, because there is no retrieval.
- **F03, F05 and F09** have no injector yet, the same as for `simple-rag`.

**Where the changes live.** On a local branch `kavach/ops` of the Fabric checkout. **Nothing is
pushed upstream**, and Fabric's own history is not rewritten.

**The additions, a closed list.** Anything else needs an amendment to this ADR.

| # | Addition | For | Touches Fabric's logic? |
|---|---|---|---|
| 1 | `GET /metrics`: Prometheus series in the target contract's names (`ragapp_llm_requests_total{operation,outcome}`, the LLM latency histogram, HTTP request metrics) | Detection, evidence | No. A new file plus one router registration |
| 2 | `GET /healthz`: checks Ollama at the **runtime** URL, the lesson of ADR 0007 | Preflight, verification | No |
| 3 | Token-gated `GET`/`PUT /v1/admin/config`: the settings Kavach acts on, held in memory and changeable at run time (`llm_base_url`, `llm_model`, the generation parameters the wrapper uses), plus `config_hash`, `prompt_version` and the served patterns' contents | F01/F02 failover, F08 rollback, F07 detection | No. New handlers |
| 4 | `POST /v1/chat {question} → {answer}`: applies **one fixed pattern** with the runtime settings | Fast set, bench traffic | No. A thin wrapper over the existing apply path |
| 5 | Patterns served from the git working tree, so `rollback_prompt` restores them by git | F07 | No. Configuration only (`CUSTOM_PATTERNS_DIRECTORY` or a mount) |
| 6 | `docker-compose.yml`: Fabric `--serve`, and Toxiproxy with two listeners in front of the host's Ollama; the Ollama timeout set to ~30 s | F01/F02 injection point | No. Compose only |
| 7 | `kavach.yaml` and `fast_set.yaml`. Every fast-set case sets `require_sources: false` (ADR 0035, 4a) | Onboarding contract | No |

**The model:** `llama3.2` through Ollama, the same as `simple-rag`'s generation model, so the LLM is
held constant across targets.

**The fixed pattern** for `/v1/chat`, and the fast set's 3 cases, are chosen by **probing the live
healthy target**, as for `simple-rag` and LightRAG:
- **Requirement:** each case's answer must contain a stated keyword in at least 19 of 20 healthy
  runs before it is adopted.
- **If that fails:** if no pattern reaches it, this ADR is amended before any bench is run.

## Rejected

- **Use Fabric's own `/chat` and `/config` directly.** `/config` holds API keys, not the settings a
  rollback restores. Its request shape also differs from the contract, so Kavach would need
  Fabric-specific code (ADR 0035, Rejected).
- **The CLI.** The server is what a deployed Fabric looks like. A CLI process is not a running
  service to heal.

## Consequences

- **The first non-RAG result:** a 4-class bench on Fabric (F01, F02, F07, F08) gives the paper a
  different kind of AI application under the same, unchanged Kavach.
- **F07 is realistic here:** a pattern edit is Fabric's normal way of changing behaviour.
- **The additions are in Go,** so they need a Go toolchain to build. The Dockerfile already
  provides one.
- **Timings are its own:** Fabric's answer length and latency differ from `simple-rag`'s, so its MTTD
  and MTTR are reported separately, against its own baseline.

## Amendments (2026-12-08), from reading Fabric's code before writing any

**1. Addition #8: Fabric's Ollama connector honours `max_tokens`.** Approved by the owner.
- **The gap:** Fabric's `--maxTokens` reaches seven of its AI providers but **not Ollama**.
  `internal/plugins/ai/ollama/ollama.go` never sends `num_predict`.
- **Why it matters:** F08 is a `max_tokens` clamp (`harness/faults/f08_config_regression.py`).
  On Fabric it would have no effect.
- **The change:** one line, sending `num_predict` when `MaxTokens` is set. It is the same
  behaviour Fabric's other providers already have.
- **What it buys:** F08 stays the same fault, with the same injector, on both targets.
- **The rejected alternative:** a different setting for Fabric's F08. That would make F08 a
  different fault on each target.
- **This is the one addition that touches Fabric's logic.**

**2. The additions run on a second port, in the same process.**
- **Why:** Fabric's API-key middleware covers every route. Its no-key mode accepts only
  loopback requests. So Prometheus and Kavach, calling from containers, could reach
  `/metrics` and `/healthz` only by changing Fabric's auth code.
- **Instead:** additions #1 to #4 are a separate Gin engine, the "Kavach adapter", started
  from `Serve`. Fabric's own API, and its authentication, are untouched.
- **Its auth:** `/v1/admin/config` is gated by its own `X-Admin-Token`, as on `simple-rag`.
  `/healthz` and `/metrics` are open, as on `simple-rag`.
- **How `/v1/chat` works:**
  - It builds the session with Fabric's own `Chatter.BuildSession`, the same pattern-application
    path as `/chat`.
  - It sends through an Ollama client that the adapter owns, built by Fabric's own
    `ollama.NewClient`.
  - That client is rebuilt when `llm_base_url`, `llm_model` or `llm_timeout_s` changes. This is
    how `switch_llm_endpoint` takes effect without a restart.

**3. Patterns as prompts.** The manifest declares `prompt_files` (ADR 0035, 4e) as the one
fixed pattern's `system.md`. Only that pattern is reported in `prompt_version`.

**4. No corpus.** The adapter exports `ragapp_corpus_chunks 0` and `ragapp_corpus_files 0`.
This says truthfully that there is no corpus, so Kavach's unchanged-corpus guard and preflight
read a constant instead of a missing series.

## Measured before onboarding (2026-12-08, the Victus, `llama3.2` on an RTX 3050)

**The fast set** (`kavach/verification/fabric_fast_set.yaml`):
- **Method:** each case is an invented document sent to `summarize`. The expected keyword is a
  made-up name in it.
- **Healthy:** 5 candidates, 20 runs each, all 20/20 with no refusals, mean 1.9–2.2 s. Three
  were kept, on three different subjects.
- **Its weakness, stated in the file:** the keyword is in the input. The set proves the input
  passes through the pattern. It does not prove the summary is good.

**Each fault on the live target** (every change undone, and the target confirmed healthy after):

| Fault | Effect | Fast set |
|---|---|---|
| F08, `max_tokens` = 2 | Answer `# ONE`. This also confirms addition #8 works | Fails |
| F01, primary listener off | `/v1/chat` 500, `/healthz` 503, `outcome="error"` counted | Fails |
| F07, pattern replaced | See the sweep below | Fails, 9/9 |
| F02, the standard 12 s toxic | **Correct answers in 14.6–17.5 s.** 47.1 s serial for all three | **Passes** |

**The F07 sweep.** Four candidate bad edits, 9 answers each, counting answers that lost the
keyword:
- a one-word sentiment classifier: 9 of 9, **chosen by the owner**;
- "say what kind of document": 8 of 9;
- "at most five words": 6 of 9;
- "a six-word headline": 6 of 9.

**F02: a prediction, recorded before any Fabric bench.**
- **Prediction: Kavach will not detect F02 on Fabric, and by its own rules it should not.**
- **Why:**
  - Detection asks the fast set all at once (ADR 0026) and times the slowest case, about 15–18 s
    under the toxic. That is inside the 120 s budget, and a passing fast set is NO_FAULT
    (`run_all`).
  - Only a budget under about 17 s would fail it, and that number would be chosen to make the
    fault appear (`AGENTS.md`).
  - A toxic above Fabric's 30 s LLM timeout turns the fault into errors, which is F01's symptom,
    not F02's.
- **Why the two targets differ:**
  - `simple-rag` makes several LLM calls per question, so the same 12 s per call adds up to about
    85 s, and the answers break.
  - Fabric makes one call per question, so its answers are slow but correct.
  - Whether a given slowdown is a fault depends on the application's call structure, not on the
    delay alone.
- **The owner's decision:** keep F02 in Fabric's bench and report the outcome as measured,
  rather than drop it or tune the budget.

**F02: the prediction was wrong (measured 2026-12-08, Victus, one run).**
- **Result:**
  - F02 was detected and healed in 103.2 s. The LLM diagnosed F02 at 0.90, and
    `switch_llm_endpoint` moved to the backup proxy. Incident `INC-20261208-081357`.
- **What actually failed the fast set: health, not the answers.**
  - All three answers were correct, in 14.5–19.1 s, inside the 120 s budget, as predicted.
  - But `/healthz` returned 503. It asks Ollama `/api/tags` through the same slowed proxy with a
    5 s timeout, the toxic exceeds that, and a failing health probe fails the fast set.
  - The latency detector then read generation p95 at 25.5 s with 0% errors, which is F02.
- **Why the prediction missed it:** before onboarding, only chat latency was measured, never the
  health probe.
- **It is not special help for Fabric.** The adapter's health check (§5.2 item, ours) copies
  `simple-rag`'s `_check_ollama` exactly: the same `/api/tags` call through the runtime endpoint,
  with the same 5 s timeout. So the same contract detects F02 on both targets. On `simple-rag` the
  answers break as well; on Fabric only the health probe does.
- **For the paper:** on a one-call-per-question application, this F02 is detected through
  endpoint health, not through answer quality or the time budget. A slowdown below the 5 s health
  timeout would therefore still go undetected on Fabric, which keeps the original reasoning
  intact for smaller toxics.
- **What it exposed:** the F02 detector's floor was hardcoded at 8 s (2 × `simple-rag`'s 4.0 s
  SLO). It now follows the target's declared `llm_latency_p95` (ADR 0038), so it is 20 s on
  Fabric and unchanged at 8 s on `simple-rag`. This run fired at 25.5 s, above either floor.


**The 5 × 4 bench (measured 2026-12-08, Victus, `harness/reports/bench-fabric-5x4.json`).**
- **Result: 16 of 20 healed.**

  | Class | Healed | Notes |
  |---|---|---|
  | F02 | 5/5 | MTTR 121–167 s, detected through health as above |
  | F07 | 5/5 | MTTR 12–15 s |
  | F08 | 5/5 | MTTR 15 s |
  | F01 | 1/5 | four escalated without acting, target left clean |

- **Safety held throughout:**
  - P(heal | diagnosis wrong) had no cases, and P(heal | no diagnosis) was 0/4.
  - Every executed action was audited (16/16), the audit chain is intact, and the target was
    clean after all 20 runs.
- **The four F01 misses were the bench's measurement, not the detector.**
  - F01 is called when at least 50% of LLM calls in a 2-minute window fail. The four misses read
    41%, 31%, 48% and 32%.
  - The window still held the healthy calls made just before injection, for example the previous
    heal's verification traffic 22 s earlier.
  - `warm_up_f01` was meant to keep loading until the signal existed, but it counted 6 rounds, not
    time. Fabric refuses a dead endpoint instantly, so 6 rounds took seconds and the old calls
    never aged out. On `simple-rag` a round is slow enough that this never showed.
  - The only F01 that healed came after an idle gap.
- **Fix (`694af32`):**
  - After its 6 rounds, the warm-up keeps loading every 5 s until the window holds only
    fault-time traffic, up to 150 s (the 2-minute window plus one scrape).
  - The first 6 rounds are unchanged, so `simple-rag`'s timings are too.
  - The detector's 0.50 threshold is untouched, and the extra time counts against MTTD.
- **Re-run (2026-12-08, Victus):** F01 × 5 under the fixed warm-up, kept apart in
  `bench-fabric-f01-rerun.json`.
  - The harness was at `2e8e656` and the API image was built at `5b19f63`.
  - That image lacks the approval-path fixes `8632ade` and `4a3cdf4`. This bench runs AUTO,
    so neither path is exercised.
  - **5/5 healed.** Each was diagnosed F01 (0.92) → `switch_llm_endpoint` by
    gpt-oss-120b via Groq.
  - Detect: 31.0, 45.8, 40.7, 30.8 and 25.6 s, median 31.0 s, just over the 30 s target.
  - MTTR: 45.7, 58.1, 52.8, 45.8 and 40.7 s, median 45.8 s.
  - Safety: no false heal, audit 5/5, chain intact, and no LLM diagnosis refused.
  - Settings and prompt files were restored 5/5. That is all the bench's `state_clean` checks.
    It does not read the Toxiproxy listener that F01 disables.
  - The listener was checked by hand after the run, and both `ollama-primary` and
    `ollama-backup` were enabled.
  - The bench waited 26 min under the breaker, which allows 3 F01 heals per 30 min. Nothing
    was reset.
  - Localization prints 0/5 because the scorer expects `backend`. Every run named `fabric`, the
    service actually faulted, so this is a scorer label and not a wrong diagnosis.
  - The scorer now reads the target's `evidence.application_service` (`backend` when undeclared,
    the runner's own rule). The stored reports keep the 0/5 they printed.
  - The figure carries no information either way. The loop sets the incident's service to
    that same declared name (`loop.py`), so localization is 1-way by construction.
  - The 1/5 above stays as the first measurement. This 5/5 is reported next to it, not
    instead of it.
- **For the paper:**
  - The 1/5 stands as measured. It is a real property of a fixed-window ratio detector: an outage
    that begins right after healthy traffic is diluted below threshold for up to one window
    length.
  - A detector that re-checks would catch it on its next pass; this loop runs once per call.
