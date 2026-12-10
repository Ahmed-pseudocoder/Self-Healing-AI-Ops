# PRD.md — Kavach

> **Autonomous Self-Healing AI Operations Platform**
> VIT · CSE-AI (E) · Group 14 · Engineering Research & Innovation (ERI) · AY 2026-27
>
> `Kavach` (कवच, "shield") is a working codename used for package names, container
> names and the repo. Swap it globally if the team prefers a different name — it
> appears only in `pyproject.toml`, `package.json`, the compose project name and
> the UI wordmark.

---

## 1. Product overview

**Name:** Kavach

**One line:** Kavach watches an AI application, works out why it broke, fixes it, and proves the fix worked — without waking anyone up.

**Product scope — read this before anything else.** Kavach is a
**general-purpose autonomous self-healing operations platform for containerised
AI workloads**. It is not a self-healing RAG system.

`Simple_RAG-Pipeline` is the **first reference workload**: the system under
management Kavach is validated against. It is one implementation of the SUM
side of the contract, not the product.

| | |
|---|---|
| **Kavach** | The general control plane: detect, collect evidence, diagnose, validate, decide, execute under a risk gate, verify, roll back |
| **`Simple_RAG-Pipeline`** | The first reference workload / validation target |
| **Architectural scope** | RAG applications, LLM applications, AI agents, multimodal systems, CV inference services, ML inference APIs, other containerised AI workloads |
| **Implemented and validated today** | **One** workload, **one** fault class (`F06`), **one** repair action |

`ARCHITECTURE.md` §1.5 draws the **north-star lifecycle** — sandbox, canary,
learning and a knowledge base — with every unbuilt stage labelled as unbuilt.
It is direction, not capability, and it does not widen the table above.

**The last row is the honest one and it governs the other three.** Kavach does
not currently support agent, multimodal or vision workloads. No adapter for
them exists and none is claimed. What exists is an architecture intended to
make adding one a matter of writing an adapter rather than forking the control
plane — and `ARCHITECTURE.md` §1.4 lists, by module, every place that intent is
not yet matched by the code. Nothing in this document should be read as a
production capability for a workload type that has never been onboarded.

**Vision:** Observability tools tell you something is wrong. Kavach closes the loop. It treats an AI application as a system that can be driven back to a declared healthy state by an agent that reasons over evidence, picks a bounded repair, executes it under a risk gate, verifies the outcome against an SLO contract, and rolls back automatically when verification fails.

**What makes it different.** Two things, stated narrowly because the field is more populated than it first appears (see §2.2):

1. **The failure classes are AI-application-level, not infrastructure-level.** Prompt regressions, retrieval collapse, LLM endpoint degradation and token blowout are operational state that nobody currently manages with SRE discipline. The infrastructure agents don't model them; the LLM-observability tools measure them but never act.
2. **The write is governed by a formal recoverability guarantee**, not by a prompt asking the model to be careful. Every repair records its inverse before executing, and verification failure unwinds it automatically.

Positioned on the autonomy ladder the field now uses (L0 read-only copilot → L4 closed-loop self-healing), the mature open-source tools sit at L2–L3 and Kavach targets a *bounded* L4: full closed-loop autonomy, but only over eight enumerated fault classes and only for actions tiered LOW.

---

## 2. Problem

Modern AI applications are chains of fragile, independently-owned parts: a model endpoint, a vector store, an embedding model, a prompt version, a retrieval configuration, a connection pool, a container runtime. A failure in any one of them surfaces as the same symptom to the user — a bad answer, a slow answer, or no answer.

Three things make this harder than classic infrastructure ops:

1. **Failure is often silent.** The service returns HTTP 200 with an ungrounded or empty-context answer. No alert fires. Liveness probes pass. The system is "up" and wrong.
2. **The diagnosis space is wide.** A latency spike could be the LLM endpoint, the vector DB, the embedding call, or a prompt that suddenly produces 4× the tokens. The symptom does not identify the layer.
3. **The repair is layer-specific.** Restarting a container does nothing for a prompt regression. Rolling back a prompt does nothing for an exhausted connection pool. Generic auto-remediation (restart, rescale) applies the wrong remedy and masks the real fault.

Current tooling splits this problem in half and solves neither end-to-end. Engineers sit in the middle, correlating a dashboard against a trace against `docker logs` at 2 a.m.

### 2.1 Why this is hard (grounded in current results)

This is not a solved problem dressed up as a project. Figures below are from the papers themselves, not from secondary summaries.

**AIOpsLab** (UIUC / UC Berkeley / Microsoft / IISc, arXiv:2501.06706) defines the four-level task ladder Kavach's loop follows — detection, localization, root cause analysis, mitigation — and evaluates agents against live fault-injected microservice environments. Overall accuracy across all problems: Flash 59.32%, ReAct 55.93%, GPT-4-with-shell 49.15%, GPT-3.5-with-shell 15.25%. On detection alone, Flash reaches 100% and ReAct 76.92%, while the non-LLM baselines sit at 15.38%. On mitigation, the paper reports GPT-4-with-shell and ReAct at roughly 43% correctness, TaskWeaver at 29%, and notes plainly that GPT-3.5-with-shell **fails to recover any failure at all**. The paper's own conclusion is that RCA and mitigation are the hardest levels and no agent is consistently strong across all four.

**STRATUS** (NeurIPS'25, arXiv:2506.02009, `xlab-uiuc/stratus`) is the current state of the art on that mitigation task and the closest prior art to Kavach's safety design. With GPT-4o it solves 69.2% (9/13) of AIOpsLab mitigation problems and 50.0% (9/18) of ITBench's, at least 1.5× the baselines.

**OpenRCA 2.0** reports that across 11 frontier LLMs, recovering the exact root-cause set succeeds in only 20.7% of cases on average. **ITBench** frontier agents resolve under a third of its 94 scenarios.

**SREGym** adds the finding that most threatens naive measurement: when an agent diagnoses correctly, mitigation still only succeeds 68–89% of the time; when the diagnosis is *wrong*, mitigation still succeeds 22–62% of the time, because agents pattern-match a symptom to a fix that happens to work without understanding the cause. **A successful heal is therefore not evidence of a correct diagnosis.** §10 measures the two independently for exactly this reason.

**Detection is solved. Diagnosis and mitigation are not.** That is where Kavach's contribution lives, and it is why v1 constrains the fault space to a finite enumerated catalogue rather than claiming to heal anything.

### 2.2 Prior art, honestly

Two clusters already exist. Kavach is not in an empty field and the PRD should not pretend otherwise.

**Cluster A — request-level self-correction inside an LLM app.** `self-healing-rag` and similar LangGraph projects classify retrieval as healthy/weak/insufficient and retry or abstain within a single request. `error-recovery` intercepts agent errors and injects recovery prompts. Published frameworks add reliability scoring with re-planning, prompt correction and tool re-selection. All of these heal *an answer*. None of them touches the deployed system's operational state.

**Cluster B — infrastructure-level agentic SRE.** K8sGPT runs deterministic Kubernetes analysers and uses an LLM only to explain findings, strictly read-only (this one is accurate). HolmesGPT is a CNCF Sandbox multi-step ReAct agent co-maintained by Robusta and Microsoft; its README still says read-only by design, **but it now ships a Kubernetes Remediation MCP toolset that applies scaling, rollbacks and resource edits, plus a Beta GitHub toolset that opens fix PRs.** It is actively crossing the read/write line. Aurora generates remediation pull requests behind a human approval gate. STRATUS executes mitigations under a formal guarantee, but it is a research system evaluated on benchmarks, not a deployable platform.

**Genuine overlaps to acknowledge, not ignore:**
- `EvoAgents` detects failures with an LLM evaluator, generates targeted prompt patches, validates them by replay against past traces, versions every prompt and offers one-command rollback. This overlaps `F07` substantially. Kavach's difference is that the prompt rollback is triggered by a production SLO breach and gated by a risk engine, not by an offline improvement loop.
- `EvoUndo` implements deterministic rollback for agent harnesses with captured pre-state witnesses, and makes the same argument Kavach does: asking an LLM to "undo what you just did" fails, hallucinates, or produces incomplete inverses. Deterministic inverses are the only workable approach.

**What remains genuinely unoccupied:** nothing in either cluster manages an LLM application's operational state (prompt version, retrieval configuration, endpoint selection) under a declared SLO contract with a recoverability guarantee and automatic verification. That is the claim, and it is narrower than "nobody does self-healing for AI."

---

## 3. Goals

**G1.** Reduce time-to-detect and time-to-recover for a declared set of AI-application failures to the point where no human is involved in the common path.

**G2.** Make every autonomous action *justifiable after the fact* — cited evidence, stated confidence, recorded risk decision, recorded inverse action, verification result.

**G3.** Make the system safe to point at a real project: it must be impossible for Kavach to take an action the project owner did not explicitly allow.

**G4.** Prove the loop end-to-end on a live demo: inject a fault, watch the console, see it resolved, inspect the audit trail.

### 3.1 Non-goals for v1

- **Not a Kubernetes operator.** Kavach v1 drives Docker Compose only. See §5.3 — the system under management happens to contain Kubernetes manifests, and that is not the same thing as Kavach supporting Kubernetes.
- Not a general AIOps platform. Not a Datadog competitor.
- Not a replacement for Langfuse/Phoenix tracing. Kavach *consumes* OTLP; it does not try to be the best trace viewer.
- Not multi-tenant, not SaaS, not hardened for untrusted input.
- Not claiming to handle novel/unseen failures autonomously. Unknown failures route to a human and are **never** auto-executed in v1 (§8.4).

---

## 4. Target users

**Primary — the solo AI builder / small team (the demo persona).**
Runs a RAG or agent application in Docker. Has no SRE. Finds out the app is broken when a user tells them. Wants something that watches it and fixes the obvious things.

**Secondary — the platform engineer evaluating autonomy.**
Already has Prometheus and tracing. Does not trust an LLM with write access. Needs the simulation and approval modes, the risk tiers, and the audit log before they would ever flip anything to autonomous.

**Tertiary — the project reviewer (faculty / panel).**
Needs to see the loop work live, understand where the AI contribution actually is, and see measurement rather than assertion.

---

## 5. Locked scope decisions

These decisions constrain everything downstream. Do not widen them without an explicit decision record in `docs/decisions/`.

| Decision | v1 | Deferred |
|---|---|---|
| **System under management** | **One** SUM: `Simple_RAG-Pipeline`, an existing local `docker-compose` RAG application, as the first reference workload (§5.1) | A second concurrent SUM; non-RAG workload adapters; Kubernetes, Vercel/Render/Netlify deploy APIs, multi-cloud |
| **Runtime** | Docker Compose only | Kubernetes (`RuntimeAdapter` is the seam) |
| **Optimisation target** | A convincing live demo for review | Benchmark runs against AIOpsLab / RCAEval |
| **Default mode** | **`SIMULATION`**, globally and for every newly onboarded project (§5.4) | — |
| **Autonomy ceiling** | A project explicitly moved to `AUTONOMOUS` executes **only LOW-risk** actions; MEDIUM goes to sandbox-then-approval, HIGH goes to human, UNKNOWN never auto-executes | Autonomous MEDIUM after a fine-tuned decision model and sufficient labelled outcomes |
| **Fault catalogue** | **Eight** classes: `F01`–`F03`, `F05`–`F09` (§6) | `F04`, index rebuild, anything outside the catalogue |

### 5.1 The first System Under Management (SUM)

**Kavach does not ship its own target application.** The SUM is replaceable by
design — it is identified by a manifest and reached through named operations
(`ARCHITECTURE.md` §1.2–§1.3). v1 onboards exactly one, and it is a pre-existing,
independently-developed RAG application:

| | |
|---|---|
| **Repository** | `NotArsal/Simple_RAG-Pipeline` |
| **Local path** | `D:\Vit\Academics Sem-5\EDI\Target_RAG-App` |
| **Base branch** | `modernize-stack` (the branch carrying the working code — **not** `main`) |
| **Relationship** | A separate git repository, a separate compose project, a separate codebase |

Using a real, pre-existing application instead of a purpose-built `demo-rag` is a deliberate strengthening of the project: the target was not designed to be healed, so none of its failure modes are staged for Kavach's convenience.

**What the target actually is** (verified against the code, not its README):

| Service | What it is | Notes |
|---|---|---|
| `backend` | FastAPI RAG service | `POST /v1/chat`, `POST /v1/upload`, `GET /metrics` |
| `db` | `ankane/pgvector` Postgres | `document_chunks` table, `vector(768)`, **no vector index** |
| `frontend` | Next.js 14 chat UI | Browser calls the backend directly; governed by its own conventions, **not** `DESIGN_SYSTEM.md` |
| `ollama` | Local LLM + embedding server | `llama3.2` for generation, `nomic-embed-text` for embeddings |
| `prometheus` | Bundled Prometheus | Superseded by the control-plane Prometheus during Kavach operation (`ARCHITECTURE.md` §2.4) |

The RAG query path is: one LLM call for query expansion → four embedding calls → four pgvector similarity queries → an optional `BAAI/bge-reranker-base` CrossEncoder rerank filtered by `RERANK_THRESHOLD` → one LLM call for generation.

**What the target does *not* have**, and therefore what Kavach cannot assume:

- **No OpenTelemetry of any kind.** No SDK, no instrumentation, no exporter. The README's claim that "FastAPI 0.115+ natively supports OpenTelemetry" is false; FastAPI has no built-in OTel. There are currently zero traces.
- **No token accounting.** Ollama returns a `usage` block; the target discards it.
- **No cache.** No Redis, no response cache, no embedding cache. This is why `F04` is retired (§6.1).
- **No externalised prompts.** Both prompts are inline f-strings in `rag.py`.
- **No vector index.** Retrieval is a sequential scan. This is why `F06`'s repair is a config rollback, not an index rebuild (§6).
- **No `/healthz`.** `GET /` returns `{"status":"ok"}` without checking any dependency.

§5.2 lists exactly what Kavach is permitted to add to close those gaps.

### 5.2 The target boundary

**Kavach is a control plane. The target is an application. Neither imports the other.** The full rule set lives in `AGENTS.md` § Target boundary; the scope consequence is here.

Kavach may add to the target **only** the following, and nothing else:

| # | Addition | Purpose | Touches business logic? |
|---|---|---|---|
| 1 | OpenTelemetry SDK + FastAPI/psycopg2/requests instrumentation | `FR-06` has no data source without it | No |
| 2 | `GET /healthz` checking Postgres and Ollama | Preflight + verification probe 1 | No |
| 3 | A narrow, token-gated config interface (`ARCHITECTURE.md` §7.2) | `switch_llm_endpoint`, `rollback_config` | No |
| 4 | Read Ollama's `usage` block into a span attribute | `F09` is impossible without it | **Two lines in `rag.py`** |
| 5 | Lower the 1200-second LLM request timeout to ~30s | Otherwise `F02` is a 20-minute hang, not a fault | **Two lines in `rag.py`** |
| 6 | Move the two prompts to `prompts/*.txt`, loaded at request time | `F07` and `F09` are impossible without it | **Mechanical extraction from `rag.py`** |
| 7 | `CHAOS_ENABLED` flag around the existing jitter middleware, default `false` | Otherwise 10–150ms of random noise contaminates every latency baseline | No |
| 8 | Toxiproxy with two listeners in front of Ollama; compose healthchecks | `F01`/`F02` injection point | No (compose only) |
| 9 | `kavach.yaml` | The onboarding contract | No |
| 10 | **Release Postgres connections in `finally` blocks** (`docs/decisions/0005`) | `F05` and repeated injection are untrustworthy without it | **Cleanup only in `rag.py`** |
| 11 | **`/healthz` reads the RUNTIME `llm_base_url`, not `OLLAMA_BASE_URL`** (`docs/decisions/0007`) | `F01` cannot reach RESOLVED without it: a successful failover left every query working and `/healthz` reporting 503 about an endpoint nothing was using | **One line in `main.py`** |

Additions 4, 5, 6 and 10 are the only ones that touch `rag.py`, and 11 is the only one that touches `main.py`, and they are deliberately the smallest change that makes the novel faults real. **No Kavach reasoning, orchestration, detection, decision or healing code goes into the target.**

**On addition 10 — a reliability fix, not a feature.** `rag.py` calls `release_connection()` inline rather than in a `finally`, so `store_chunks` (rag.py:14–38) and `retrieve_relevant_chunks` (rag.py:103–152) leak a pooled connection on any exception. With `SimpleConnectionPool(1, 10)`, ten failed requests exhaust the pool. That matters to Kavach specifically for two reasons:

1. **It makes `F05` untestable.** A pool-exhaustion fault cannot be measured on a system that exhausts its own pool as a side effect of unrelated failures.
2. **It makes every repeated injection untrustworthy.** Each failed injection of *any* fault leaks a connection, so run 9 of a 20-cycle stability test is not operating on the same system as run 1. That invalidates the `ROADMAP.md` acceptance criterion "20 cycles leave the stack identical to the start state."

Scope is strictly bounded: wrap acquire/release in `try/finally`. **No redesign of the database layer, no schema change, no pooling-strategy change.** Recorded as a required target reliability fix in `docs/decisions/0005-target-reliability-fixes.md`, and scheduled in `ROADMAP.md` P1.

### 5.3 Kavach is the sole self-healing controller

The target repository already contains its own partial self-healing mechanism, built before Kavach existed:

- `backend/aiops_agent.py` — a LangGraph `StateGraph` whose `heal_service` node deletes Kubernetes pods
- `POST /v1/webhook/alert` — an **unauthenticated** route that invokes it with a service label and namespace taken from the request body
- `k8s/` — Deployment and Service manifests
- `docs/ADR-002-AIOps-and-Resilience.md` — which declares Kubernetes mandatory for self-healing

**In v1, Kavach is the only component permitted to mutate the system under management.** A second writer breaks `FR-15a` (writer exclusivity) outright, and the existing mechanism satisfies none of Kavach's safety requirements: no allow-list, no risk tier, no inverse, no idempotency key, no pre-state witness.

Resolution, recorded in `docs/decisions/0003-sole-healing-controller.md`:

| Artefact | Disposition |
|---|---|
| `backend/aiops_agent.py` | **Kept on disk** for historical and reference value. Not imported, not reachable, not executed |
| `POST /v1/webhook/alert` | **Removed from the running application.** The route is not registered |
| Pod deletion | **Unreachable.** No code path can invoke it |
| `k8s/` manifests | **Left on disk, unused by Kavach v1** |
| `langgraph` / `langchain` / `kubernetes` deps in the target | Left in place unless removing the route makes them unused; not a Kavach concern |
| The target's `ADR-001` / `ADR-002` | **Not modified.** Kavach records its own decision on its own side |

**For reviewers, stated plainly:** the target repository contains Kubernetes manifests and a Kubernetes client dependency. Kavach v1 does not support Kubernetes, does not read those manifests, and does not call the Kubernetes API. "The target contains Kubernetes files" and "Kavach supports Kubernetes" are different statements, and only the first is true.

### 5.4 Operating modes and the default

Three modes, defined once here and referenced everywhere else:

| Mode | Behaviour |
|---|---|
| **`SIMULATION`** | Produces a complete plan and a dry-run diff. **Zero writes of any kind.** This is the global default and the default for every newly onboarded project |
| `APPROVAL` | Every action, at every risk tier, goes to a human |
| `AUTONOMOUS` | LOW executes automatically · MEDIUM goes to sandbox-then-approval · HIGH goes to a human · `UNKNOWN` never auto-executes |

A project may only be moved out of `SIMULATION` after preflight passes (§8.1) **and** an explicit per-project configuration change. Nothing moves a project to `AUTONOMOUS` implicitly, and `kavach.yaml` omitting `mode` means `SIMULATION`.

---

## 6. The fault catalogue

v1 defines exactly these **eight** classes. Each one is a closed tuple: **injector → detection signal → RCA path → repair action → verification probe → risk tier.** Anything outside the catalogue is an `UNKNOWN` failure and follows the unknown-failure flow (§8.4).

**Five of the eight have a v1 injector** — `F01`, `F02`, `F06`, `F07` and `F08`, which are the complete contents of `FAULTS` in `harness/inject.py`. *(`F02` added 2026-11-10 under `decisions/0023`; everything below this sentence that says four was true of every measurement taken before that date.)* *(Corrected 2026-11-10: this paragraph previously claimed seven, naming only `F03` as deferred. That was never true of the code. Every number in `EXPERIMENT_CLOSURE_ABLATION.md` and in `REPORT_DRAFT.md` §4 is measured over the four, which is why the error did not propagate into a result — but it did mis-state the project's coverage, and coverage is the thing a reviewer checks first.)* `F03`, `F05` and `F09` stay in the catalogue — detection signal, repair and risk tier are defined for each — but are excluded from `make bench` until their injectors exist. `F03` is deferred by §6.4 because no honest way to inject it against this target has been found.

| ID | Fault class | Detection signal | Repair action | Risk |
|---|---|---|---|---|
| `F01` | **Primary LLM endpoint outage** (5xx / connection refused) | Error rate on LLM spans > 20% over 60s | `switch_llm_endpoint` (primary → backup path) | LOW |
| `F02` | **Primary LLM endpoint latency degradation** | p95 LLM operation duration > SLO × 2 | `switch_llm_endpoint` | LOW |
| `F03` | Container crash-loop / OOM — **injector deferred, §6.4** | Restart count > 2 in 5 min, or exit code 137 | `restart_container`; `raise_memory_limit` one step | LOW |
| `F05` | Connection pool exhaustion | Postgres connection errors; pool saturation gauge | `restart_container` (dependent service) | LOW |
| `F06` | Retrieval collapse (empty / low-similarity hits) | Mean top-k similarity below floor; empty-context rate up; fast-eval pass rate drop | `rollback_config` — restore last-known-good `RERANK_THRESHOLD` | MEDIUM |
| `F07` | Prompt version regression | Fast-eval pass rate drops after a prompt change | `rollback_prompt` to last-known-good version | MEDIUM |
| `F08` | Config / env regression | Config hash changed + SLO breach within the window | `rollback_config` to last-known-good | MEDIUM |
| `F09` | Token/cost blowout | Tokens per request > 3× baseline | `rollback_prompt`; clamp `max_tokens` | MEDIUM |

**Why this list:** every entry is AI-application-specific or directly upstream of AI behaviour, injectable deterministically **against this target**, repairable with a bounded action, and verifiable. `F06`–`F09` are the ones no existing open-source tool heals, and they carry the novelty claim (§2.2).

**IDs are stable identifiers, not indices.** `F04` is retired and its number is **not** reused or renumbered. The catalogue runs `F01, F02, F03, F05, F06, F07, F08, F09` — eight entries with a gap. IDs appear in logs, the UI, tests and the metrics table, so renumbering would silently invalidate recorded results.

### 6.1 `F04` is retired

The original catalogue included `F04` cache poisoning / stale cache, repaired by `flush_cache`.

**The target has no cache.** No Redis, no response cache, no embedding cache. The one cache-shaped object in the codebase (`_cached_ranker` in `rag.py`) is a loaded model handle, not a data cache — poisoning it is not possible and flushing it means reloading a model.

`F04` is therefore **dropped from v1**, and Redis is **not** added to the target merely to manufacture a fault for it. Building a feature in order to have something to break is the wrong direction, and a reviewer would be right to say so.

Consequences, applied throughout: the catalogue is eight entries, not nine; `flush_cache` is removed from the action registry and the risk-tier table; there is no `F04` integration test. The benchmark denominator is **seven** injectable faults — eight classes minus `F03`, whose injector is separately deferred (§6.4) — so `make bench` is 7 × 5 = **35 injections**, not 45.

> **Noted for a possible future decision record.** The target recomputes embeddings on every query, serially, four per request. An embedding cache would be a genuine ~4× latency improvement the application should arguably have on its own merits — at which point `F04` becomes legitimate rather than contrived. That is an improvement to the target, proposed on the target's terms, and is explicitly **not** in v1 scope.

### 6.2 Retired and unimplementable actions

Recorded so nobody re-adds them from an older draft:

| Action | Status | Why |
|---|---|---|
| `flush_cache` | **Removed** | No cache exists; `F04` is retired |
| `rebuild_index` | **Future scope** | The target has no vector index and no snapshot mechanism. `F06` repairs by config rollback instead (§6) |
| `scale_replicas_up` | **Unimplementable** | The target's compose binds host port `8000:8000`; a second backend replica cannot start |
| `retry_request` | **Removed** | No hook exists in the target's request path |
| `switch_model` | **Renamed** to `switch_llm_endpoint` | See §6.3 — it switches endpoint, not provider |
| `apply_patch` | **Added 2026-10-15** | An LLM-authored diff to a manifest-declared file. HIGH risk always, sandbox mandatory, git-revertible, never autonomous. Contract in `ARCHITECTURE.md` §6.2.1 |

### 6.4 `F03`'s injector is deferred

`F03` container crash-loop / OOM looks like the easiest fault in the catalogue. Against this target it is not, and the reason is worth recording rather than discovering in week 10.

The target's `docker-compose.yml` sets **`restart: always`** on `backend`. Docker therefore restarts a killed or OOM-killed container within seconds, unprompted. Three consequences:

1. **Docker wins the race.** Kavach's detection tick is 15s and its loop budget is 3 minutes. Docker's restart is immediate. A demo of `F03` would show Docker self-healing and Kavach arriving afterwards to announce that the problem is gone — which is a demonstration of Docker, not of Kavach.
2. **The obvious workaround is dishonest.** Removing `restart: always` would make `F03` injectable, but it would do so by *deliberately degrading the target's existing resilience in order to manufacture a failure Kavach can be seen fixing*. That inverts the entire premise of the project. **It is forbidden** — the target's resilience is not ours to weaken, and a reviewer who reads the diff would be right to treat it as staged.
3. **A crash the restart cannot fix is a different fault.** A memory limit low enough that the process OOMs again on every boot produces a genuine crash-*loop*, which `restart: always` cannot resolve and Kavach legitimately can (by `raise_memory_limit`). This is the honest version — but it requires finding a limit that reliably OOMs the target's Python process during startup without being so low the container never starts at all, and that is empirical work, not a design decision.

**Therefore:** `F03` stays in the catalogue as a defined class. Its injector is **deferred until option 3 is demonstrated to be deterministic** (20 cycles, same outcome). It is excluded from `make bench` and from the metrics denominator until then. **No placeholder or simulated `F03` injector is to be written** — a fault injector that does not really inject the fault it claims is worse than an absent one, because it silently corrupts every number computed from it.

If `F03` is never implemented, that is an acceptable v1 outcome and is reported as such. It is an infrastructure-level fault that prior art already covers (§2.2); none of the project's novelty claim depends on it.

### 6.3 `F01`/`F02` are endpoint faults, not provider failover

The target has exactly **one** Ollama service. Calling `F01`'s repair a "multi-provider failover" would be dishonest, and a reviewer who reads the compose file will notice.

The real mechanism is a fault injected into one **path** to a single model server:

```
                     ┌─ Toxiproxy listener A ─┐
  target backend ────┤   (PRIMARY path)       ├──▶ ollama:11434
   (configurable     │   fault injected here  │
    endpoint)        └────────────────────────┘
                     ┌────────────────────────┐
                  ───┤ Toxiproxy listener B   ├──▶ ollama:11434
                     │   (BACKUP path)        │
                     │   never faulted        │
                     └────────────────────────┘

  Kavach RCA calls ───────────── direct ──────▶ ollama:11434
                        (bypasses Toxiproxy entirely)
```

- `F01` injects a `down` toxic on **listener A only**. Listener B stays healthy.
- `F02` injects a `latency` toxic on listener A only.
- The repair, `switch_llm_endpoint`, points the target's LLM base URL at listener B. Its inverse points it back at listener A.
- **Kavach's own RCA and evaluation calls go directly to Ollama**, never through Toxiproxy. Breaking the target's primary path must never blind the control plane that is diagnosing it.

The honest property being demonstrated is **endpoint-level failover with a recorded inverse**, not multi-provider resilience. The mechanism generalises to real independent providers without a code change — the endpoint is configuration — but v1 does not claim to have tested that.

---

## 7. Core features

Two orthogonal axes, deliberately separated because conflating them caused the Laya contradiction in the previous draft:

- **Priority** — `P0` required for the demo · `P1` required for the report · `P2` stretch.
- **Phase** — *when* it is built (`ROADMAP.md`). A `P1` feature may legitimately be scheduled late.

> **Phase numbers are the ones in `ROADMAP.md`, canonical as of 2026-10-04.**
> The `F06` work that an earlier draft split across "P2 injector" and "P3 dumb
> loop" is one phase, P2; LLM RCA is P3; everything after shifted down by one.
> A ✅ marks what is delivered, and a note marks what is only partly delivered.

| ID | Feature | Priority | Phase |
|---|---|---|---|
| `F-ONB` | Project onboarding + preflight validation against a `kavach.yaml` manifest | P0 | P1 ✅ |
| `F-SLO` | SLO contract declaration as PromQL expressions — the machine-checkable definition of "healthy" | P0 | P1 ✅ |
| `F-TEL` | Telemetry ingestion: OTLP traces/metrics/logs + Prometheus query | P0 | P1 → P6. *Prometheus query is live; the OTLP receiver inside Kavach is not built and nothing in the loop reads a trace* |
| `F-VER-FAST` | **Fast verification**: health probe + short SLO window + 3 deterministic quality checks | P0 | P2 → P6. *Health and the 3 quality checks are live; the SLO-window probe is not* |
| `F-DET` | Detection layer: SLO breach + statistical anomaly detection | P0 | P2 → P5. *`F06` detection is live; anomaly detection and the other fault classes are not* |
| `F-SAFE` | Safety / decision engine: risk tiering, allow-list, blast radius, circuit breaker | P0 | P6. *Not started — see the head note on `ARCHITECTURE.md` §6* |
| `F-HEAL` | Executor with an undo stack and a recorded inverse for every repair | P0 | P2 → P6. *One action with a recorded, verified inverse is live; the undo **stack** and the writer lock are not* |
| `F-VER` | Three-probe verification + automatic rollback on failure | P0 | P2 → P6. *Two of three probes; escalation on verification failure is live, the severity early abort is not* |
| `F-AUD` | Immutable, hash-chained audit trail of every autonomous action | P0 | P6. *Not started. Incidents live in memory and the console's history empties on restart; the harness still writes JSON under `harness/reports/`* |
| `F-INJ` | Fault injection harness for the eight catalogue entries | P0 | P2 → P5. *`F06` live and 20/20 stable; seven remain* |
| `F-RCA` | Evidence-grounded RCA with cited evidence and calibrated confidence | P0 | P3 ✅ for `F06`. **Confidence is *not* calibrated** — it is raw model output; calibration is P7 (`ARCHITECTURE.md` §6.4) |
| `F-UI` | Live operations console | P0 | P4 ✅. *Three zones, live loop over WebSocket, generated API client. No approval dialog, audit table or mode switch — those need P6* |
| `F-MODE` | Three operating modes: `SIMULATION` / `APPROVAL` / `AUTONOMOUS` (§5.4) | P0 | P6. *Not started — see the corrected note below* |
| `F-GIT` | Git isolation: `kavach/ops` branch off `modernize-stack`, commits for every config/prompt change | P0 | P7. *The branch discipline is honoured by hand today; the adapter is not built, and no action has written a versioned file yet* |
| `F-UNK` | Unknown-failure flow — evidence → hypotheses → risk → escalate (never auto-execute) | P1 | P6. *The `UNKNOWN` **gate** is already live in the RCA validator; the hypothesis flow is not* |
| `F-EVAL-FULL` | Full offline evaluation runner for research measurement | P1 | P7 |
| `F-MEM` | Incident knowledge base with similarity retrieval over past incidents | P1 | P7 |
| `F-DEC` | ~~Pluggable decision model — rule engine is authority, Laya adapter in shadow~~ (§7.1) | **P1** | ❌ **CUT** (`ADR 0009`). Shadow-only by design, so this removes a comparison, not a capability. The rule engine was always the permanent v1 authority |
| `F-SBX` | ~~Sandbox: clone the stack, apply the repair there first~~ | P1 | ❌ **CUT** (`ADR 0009`), together with `F-CODE` — `ROADMAP.md`'s P6 cut line makes them one decision. The approval path is proven live without it |
| `F-CODE` | ~~**Generated repair — `apply_patch`**: an LLM-authored diff to a declared file, HIGH risk, sandbox-gated, git-revertible~~ | P2 | ❌ **CUT** (`ADR 0009`). Never registered, so `permit()` could never authorise it. The six constraints in `ARCHITECTURE.md` §6.2.1 remain specified and unbuilt |
| `F-BENCH` | AIOpsLab / RCAEval harness adapter | P2 | — |

**`F-MODE` note, corrected 2026-10-04.** The earlier draft said `SIMULATION` is the default from the first line of code written. **It is not, because there is no mode plumbing yet** — the P2/P3 loop has no mode parameter to default. What makes that tolerable for now is narrower and should be stated as such: the loop is invoked explicitly by a harness, never on a timer, so it cannot act unattended. **The mode check must land with the safety engine in P6, before anything invokes the loop automatically.** P6 then adds `APPROVAL`'s interrupt/resume flow and the full `AUTONOMOUS` tier routing.

### 7.1 On the decision model — read the model card before building this

> **❌ CUT 2026-10-18 (`ADR 0009`). Laya is not built and will not be in v1.**
> Everything below stands as specification and as a dependency assessment —
> the three defects were re-verified against their primary sources on
> 2026-10-18 and all three still hold — but no `laya-serve` sidecar exists,
> nothing calls it, and the rule engine remains the sole decision authority,
> which §7.1 always said it would be permanently in v1. Typed-decision frames
> are still logged, so the corpus keeps accumulating and the work stays
> startable later. **Nothing in this section describes running software.**


**Resolution of the P1/P2 contradiction: `F-DEC` is `P1` in priority and scheduled in `P7`. Laya is shadow-only in v1 and never gates an action.** Priority and phase are separate concepts; the previous draft conflated them and stated both P1 and P2 in four different places.

Laya is real and a much better fit than the synopsis assumed, but it has three documented defects that will silently break a naive integration. All figures below are from the official model card (`huggingface.co/convaiinnovations/laya`), not from secondary coverage.

**What it is.** An Apache-2.0, non-autoregressive "System 1" decision model from Convai Innovations. ModernBERT-large backbone fully fine-tuned plus a decision head trained from scratch (2 transformer layers, an option-marker scorer, an act/escalate head) — 421M total. Trained with RLCD: reinforcement learning against strictly proper scoring rules, so honest probabilities are the reward-maximising output. Every question in a call is answered in one forward pass, ~33–40ms on a T4. `pip install laya`. It never generates text, so there is nothing to parse and nothing to hallucinate.

**Three primitives:** `choice` (select an option, with a distribution), `score` (ordinal), `noul` (boolean probability).

| Checkpoint | Backbone | Params | Context |
|---|---|---|---|
| `laya` | ModernBERT-large | 421M | 512 (`head_max_len` 192, ~320 for state) |
| `laya-multilingual` | mmBERT-base | 322M | 1024, up to 8192 |
| `laya-typed-decisions` | ModernBERT-large | 421M | 1024 (`head_max_len` 256, ~768 for state) |

**The finding that makes it worth doing at all.** `laya-typed-decisions` is already fine-tuned on four workflows, and two of them are our problem domain: **agent-trace observability (0.730)** and **security incidents (0.766)**. By primitive: `noul` 0.857, `choice` 0.733, `score` 0.723. This is far closer to Kavach's decision shape than "a generic classifier we'd have to train from scratch."

**Three defects to design around. These are not speculation; they are in the card's own "Honest Limits" section.**

1. **Never use `noul` for the gate decisions.** `noul` renders its options as `false:`/`true:` and the card reports that this label pair can dominate the answer, returning a confident "no" for clearly positive input (issue #156). The synopsis's "Should this action be executed automatically? Yes/No" is precisely a `noul` question. **Ask it as a two-option `choice` with neutral keys `A`/`B` and the yes/no wording as the descriptions.** The card recommends exactly this workaround.
2. **Never gate on `action.act_probability`.** It reads 1.0 for almost every input and its raw logits run *against* correctness — AUROC 0.30 on 396 labelled decisions (issue #185). The act/escalate head is the obvious thing to wire a safety gate to, and it is the wrong thing. **Gate on `confidence`, which reaches AUROC 0.77 on the same items.**
3. **It ships over-confident and must be temperature-refit on our own data.** Refitting one temperature per (question type, option count) moves mean ECE from 0.466 to 0.081. Since the console displays confidence, uncalibrated probabilities are a correctness bug, not a polish item.

Also: `score` is the weakest primitive (SST-5 0.372), so **risk tier must be a `choice` over LOW/MEDIUM/HIGH, not an ordinal `score`**. High-cardinality questions degrade past ~20 options; with eight fault classes and five actions we are comfortably inside that.

**Therefore the v1 plan:**

- **The deterministic rule engine is the decision authority, permanently, in v1.** It is auditable, explainable to a panel, and correct by construction over an eight-entry catalogue.
- **Laya runs in shadow.** It receives the same decision inputs, produces its decision independently, and its agreement/disagreement with the rule engine is logged. It **never** gates execution, **never** overrides the safety engine, and is **never** the source of truth for a risk decision in v1.
- Decisions are logged in Laya's typed-decision format from the safety engine (P6) onward regardless of whether Laya itself is running, building the fine-tuning corpus at zero cost.
- The fine-tuning loop runs on **Kaggle's free 2×T4 GPUs** via the project's published notebook, so no GPU budget is required. The fine-tuned model in the live path is out of scope (§11).
- Integration is cheap: `laya[serve]` exposes `laya-serve` as an HTTP sidecar. A sidecar container is the lowest-coupling option and keeps Laya's dependencies out of the control-plane image entirely.
- The ~768-token state budget on `laya-typed-decisions` means the graph must compress an incident into a **decision frame**, not pass raw evidence. That compression is real work and is scheduled in P7.

One operational note: `transformers` probes for TensorFlow at import and its abseil runtime can deadlock model construction, so `laya.load()` hangs if TF is installed. Running Laya as a sidecar makes this a property of one container rather than a constraint on the whole stack.

**DEPENDENCY RE-CHECKED 2026-10-18. All three defects still hold; nothing above needs correcting.**

Laya ships fast — `v0.4.11` the day before this check, 33,294 stars, and the
numbers above were written against the `0.3.x` line. A dependency whose
defects shape our architecture is worth re-reading before the viva rather
than cited from weeks-old notes, so each of the three was checked against its
primary source.

| Defect | Status on 2026-10-18 | Primary source |
|---|---|---|
| 1. Never use `noul` for gate decisions | **Still unfixed.** Maintainer: *"The English-checkpoint bias itself needs a retrained checkpoint, so this stays open."* The README still recommends the two-option `choice` with neutral keys | [#156](https://github.com/NandhaKishorM/laya/issues/156) |
| 2. Never gate on `act_probability` | **Still unfixed, reconfirmed 2026-10-11.** Maintainer: *"the operative advice is unchanged… do not gate on `act_probability`. Its raw logits run against correctness at AUROC 0.30 on 396 labelled decisions, while `confidence` reaches 0.77 on the same items."* | [#185](https://github.com/NandhaKishorM/laya/issues/185) |
| 3. Ships over-confident; must be temperature-refit | **Still true.** Card: ECE 0.213, and *"treat its confidence as uncalibrated"* until refit | `laya-typed-decisions` model card |

**So §7.1 above stands unchanged and the v1 plan needs no rework.** That is
the result worth having: the three workarounds this project designed around
are still the correct ones.

**One caveat on #156, stated rather than resolved.** The page metadata reads
*closed* while the maintainer's own comment on it says *"this stays open"*.
That contradiction was not resolvable from the page. The substance — the bias
needs a retrained checkpoint, and the neutral-key `choice` is still the
documented workaround — is the reliable part; the state label is not. Do not
cite #156 as open or closed in the report without re-checking.

**Two mechanism details worth having before P7 touches this.** On #185 the
maintainer has now measured and rejected the obvious fix twice: a `LayerNorm`
before `act_head` cannot be added at load time, because the shipped
checkpoints store `act_head.0.weight` at `(256, 1028)` and inserting anything
at index 0 collides with it — and more fundamentally, a `LayerNorm` with
γ=1 is not an identity, so even a shape-compatible insert would feed the
trained `Linear` inputs on a scale it was never fitted on. The act head needs
retraining, not calibrating. Separately, defect 3 has a sharper form than
§7.1 records: `temperature_by_options` is **inherited from the base
checkpoint and overrides** the per-type temperatures fitted for
`laya-typed-decisions`, and those per-type values (`[1.0148, 1.0374,
1.0575]`) were themselves fitted on a slice of the training data
([#186](https://github.com/NandhaKishorM/laya/issues/186)). Both layers have
to be refit, not just one.

**Four things that did not exist when §7.1 was written.** None of them
changes the v1 plan — Laya is P7, P7 has not started, and chasing a
dependency's new features against this deadline is the scope creep §11
exists to prevent. Recorded so P7 starts from the current state rather than
from this document's snapshot:

- **`laya.calibrate`**, including `fit_abstention_thresholds`. Defect 3 says
  we must refit on our own data; there is now first-party tooling for exactly
  that, and an abstention threshold is a natural fit for a shadow engine that
  should decline rather than guess.
- **ONNX export plus Rust, Go and TypeScript SDKs.** Potentially material:
  `ARCHITECTURE.md` §2.2 and `AGENTS.md` mandate the sidecar partly because
  `transformers` probes for TensorFlow and abseil can deadlock `laya.load()`.
  An ONNX runtime path removes that failure mode rather than isolating it.
  **The sidecar decision is not reopened here** — it is cheap, already
  specified, and isolating a dependency tree is worth doing on its own merits.
- **MCP `laya_predict_long`** for states past the context window, which
  overlaps the decision-frame compression §7.1 schedules as real P7 work.
  Check whether it subsumes part of that before building it.
- **An opt-in `labels` override** (PR #163), which lets the label-word effect
  behind defect 1 be *measured* without changing defaults. That is the
  cheapest publishable micro-result available here: whether neutral keys
  actually help on Kavach's own decision frames is currently asserted from
  the card, not measured on our data.

---

## 8. User flows

### 8.1 Onboarding a project

1. User points Kavach at a directory containing a compose file.
2. Kavach runs **preflight** and reports pass/fail per check:
   - Git repository initialised and worktree clean
   - The declared base branch exists (`modernize-stack` for this target) and `kavach/ops` can be created from it
   - Docker socket reachable; compose file parses; all services resolve
   - **Every resolved container carries the onboarded project's compose-project label** (§9.1, `FR-26`)
   - Every service declares a health endpoint, and each one responds
   - OTLP endpoint reachable from inside the target network
   - `kavach.yaml` present and valid
   - SLO contract declared, every PromQL expression parses and evaluates, and is currently satisfied (baseline capture succeeds)
   - Allowed actions declared; no action requires a credential Kavach does not hold
   - **No competing writer:** the target exposes no self-healing route (§5.3)
3. Any failed check blocks enablement and shows the exact remediation command.
4. On pass, Kavach captures a **baseline**: 10 minutes of metrics, the fast-verification scores, the config hash, the prompt version (git SHA of the prompts directory), and the current `RERANK_THRESHOLD`. This baseline is what "last-known-good" means.
5. Project moves to `ARMED`, in `SIMULATION` mode (§5.4). Moving it further is a separate, explicit act.

**Preflight is a differentiator.** No tool in the current field has a formal onboarding contract; they attach to whatever is running and hope.

### 8.2 Autonomous low-risk heal (the demo path)

Project is in `AUTONOMOUS`. Fault `F01` is injected. The console shows, in sequence:

1. **Detected** — error rate breach, with the breaching PromQL expression and window.
2. **Evidence** — spans, logs, container states, recent changes, collected in parallel.
3. **Diagnosed** — `primary_llm_endpoint_outage`, confidence 0.91, with three cited pieces of evidence and the alternatives that were ruled out.
4. **Planned** — `switch_llm_endpoint(primary → backup)`, inverse `switch_llm_endpoint(backup → primary)`.
5. **Risk: LOW** — allow-listed, project ownership verified, blast radius OK, circuit breaker OK → auto-execute.
6. **Executing** — live action log, under the writer lock.
7. **Verifying** — fast verification: health probe, 120s SLO window, 3 deterministic quality checks. All three green.
8. **Resolved** — MTTD 14s, MTTR 96s. Audit entry written, new baseline captured.

### 8.3 Medium-risk approval heal

Same until step 5. Risk is MEDIUM, so:

5. ~~Kavach clones the stack into an isolated sandbox project, applies the repair there, runs fast verification against the sandbox.~~ **CUT (`ADR 0009`): `F-SBX` was cut, so this step does not happen and a proposal carries no sandbox result.** The conditional this step was written with — *"if `F-SBX` is cut, this step is skipped"* — is now the actual behaviour rather than a contingency.
6. Console shows a **proposal**: diagnosis, proposed diff, sandbox verification result, risk rationale, inverse action.
7. Human approves or rejects. Rejection is recorded with a reason and feeds the knowledge base.
8. On approval, execute → verify → resolve, identical to the low-risk path.

### 8.4 Unknown failure — never auto-executed in v1

SLO is breached but no catalogue entry matches. The v1 rule is explicit and unconditional:

```
Unknown failure
  → collect evidence (wider window, all signals)
  → generate ranked hypotheses with confidence
  → risk-assess every candidate repair
  → optionally test the top candidate safely (sandbox, if available)
  → ALWAYS escalate to a human
  → store the episode
```

1. Collect evidence across a wider window and all signals.
2. Generate ranked hypotheses with confidence.
3. For each hypothesis above threshold, derive a candidate repair.
4. **Risk-assess every candidate.** This is recorded for the audit trail and the report; it does **not** authorise execution. Any candidate that is not LOW and allow-listed is marked ineligible-for-sandbox and carried forward as evidence only.
5. **Optionally** test the top *eligible* candidate in the sandbox, if a sandbox is available. No sandbox, or no eligible candidate, is not a failure — the flow proceeds.
6. **Always escalate to a human**, with the full hypothesis set and any sandbox evidence. **v1 never auto-executes against an unknown failure, at any risk tier, in any mode.**
7. Store the episode — hypotheses, human decision, outcome — in the knowledge base.

Steps 4 and 5 exist to produce evidence and a decision corpus, not to unlock execution. The previous draft's "anything not LOW and allow-listed stops here" wrongly implied the flow terminates; it does not — it always reaches step 6.

### 8.5 Failed verification → rollback

1. Repair executes, fast verification fails on any of its three probes.
2. Kavach unwinds the **undo stack** in reverse order, under the same writer lock (`ARCHITECTURE.md` §6.0).
3. Re-verifies that the unwind restored the pre-repair state against the recorded pre-state witnesses.
4. Marks the incident `ESCALATED`, freezes further automation on that service, notifies.
5. Records the failed hypothesis so the same repair is ranked lower next time.

**Early abort.** Independently of the above, if the scalar severity metric *increases* after any action, the stack unwinds immediately without waiting for the verification window to close (`FR-15c`).

---

## 9. Requirements

### 9.1 Functional

**Onboarding**
- `FR-01` The system shall refuse to enable self-healing on a project failing any preflight check.
- `FR-02` The system shall require a declared SLO contract before enabling.
- `FR-03` The system shall require an explicit action allow-list; the default allow-list is empty.
- `FR-04` The system shall capture a last-known-good baseline at enablement and after each verified heal.
- `FR-05` The system shall create and use a dedicated `kavach/ops` git branch, **branched from the declared base branch (`modernize-stack`)**, for any change it makes to project files. It shall never commit to `main`, never commit to the user's working branch, and **never push to any remote**.
- `FR-26` **Project ownership.** Before any Docker mutation, the system shall verify that the target container belongs to the onboarded compose project, by compose-project label and service name. A container that does not match is not actionable, regardless of allow-list or risk tier.
- `FR-27` **No arbitrary execution.** The system shall expose no interface that runs a shell command, a script, or an operator-supplied string against the target. Every action is a named, registered adapter with a typed parameter model.

**Observation & evaluation**
- `FR-06` The system shall ingest OTLP traces, metrics and logs over HTTP, and shall normalise LLM span attributes into Kavach's internal schema at the ingestion boundary (`ARCHITECTURE.md` §2.3).
- `FR-07` The system shall run a **fast verification** check set on demand, completing well inside the `PF-04` loop budget. It consists of exactly three probes:
  1. **Health** — `GET /healthz` on every declared service returns healthy.
  2. **SLO / latency** — every declared SLO expression is satisfied over a short window.
  3. **Deterministic answer quality** — **exactly 3 cases, run serially when verifying a repair** (the detection pre-check asks all three at once, ADR 0026, because there the budget is not the safety check), within a **120-second** budget, each asserting **expected-keyword presence** in the answer **and** that the answer is **not a refusal** (the target returns the literal strings "I don't know based on the provided document(s)" and "I don't have any documents to search through yet" when retrieval yields nothing).
- `FR-07c` **The 3 cases are selected empirically against the live clean baseline, never assumed.** A case qualifies only if it passes on repeated runs against a healthy system. A case that is intermittent on a healthy system generates false rollbacks, which is a worse failure than no probe at all. The same 3 cases are used before injection, during injected degradation, and after recovery, so the three measurements are comparable.
- `FR-07d` **A quality probe must fail when retrieval fails.** A case whose answer the model can produce from its own parameters, without any retrieved context, cannot detect `F06` and must not be selected — it would report healthy while retrieval is destroyed. Grounding is checkable deterministically: the target appends a `**Sources:**` block to an answer if and only if chunks were retrieved and the answer is not a refusal.
- `FR-07b` **Fast verification shall contain no model-scored metric.** Keyword presence and refusal detection are string operations. No LLM judge, no embedding similarity, no RAGAS metric, and therefore no cloud API key (`PL-02`) and no nondeterminism in the recovery path. A probe that cannot return the same verdict twice on the same answer is not a verification probe.
- `FR-07a` The system shall run a **full evaluation** on a schedule and on demand for research measurement. The full evaluation is **never** a mandatory probe in the live recovery loop.
- `FR-08` The system shall maintain rolling baselines per metric for anomaly detection.
- `FR-28` The system shall record per-request token usage, read from the LLM response's `usage` field, and shall **never** log prompt bodies, user content, or secrets.

**Detection & diagnosis**
- `FR-09` The system shall detect SLO breaches within 30 seconds of the breach window closing.
- `FR-09a` **SLO contracts are PromQL expressions.** The detection engine shall evaluate a declared expression against Prometheus and compare the scalar result to a threshold. It shall not assume a bare metric name, and shall not reference metrics or labels that the target does not expose.
- `FR-10` The RCA engine shall emit a root cause, a confidence score, a list of cited evidence IDs, and the alternatives considered and rejected.
- `FR-11` The RCA engine shall be able to return `INSUFFICIENT_EVIDENCE` and shall do so rather than produce an uncited diagnosis.
- `FR-12` No action shall be proposed from a diagnosis below the configured confidence threshold.
- `FR-29` A diagnosis of `UNKNOWN` shall never result in an automatically executed action, in any mode, at any risk tier (§8.4).

**Safety**
- `FR-13` Every action shall carry a risk tier assigned before execution.
- `FR-14` The system shall execute only actions present in the project's allow-list, regardless of risk tier or mode.
- `FR-15` The system shall record an inverse action before executing any repair; a repair with no inverse is not executable in `AUTONOMOUS` mode.
- `FR-15a` **Writer exclusivity.** At most one component may mutate the system under management at any time, enforced by an explicit lock. Execution and rollback can never interleave. The target shall expose no self-healing mechanism of its own (§5.3).
- `FR-15b` **Stack-based faithful undo.** A repair may be a sequence of actions. Each state-mutating action pushes its inverse onto a per-incident undo stack, and abort unwinds the stack in reverse order. A single recorded inverse is not sufficient for multi-action repairs.
- `FR-15c` **No regression.** The incident's severity metric must not increase across an incident's lifetime. If a repair makes the SLO breach worse, the stack unwinds immediately without waiting for full verification.

> These three are **Transactional No-Regression (TNR)**, formalised in STRATUS (NeurIPS'25). They are not optional polish. STRATUS's own ablation on AIOpsLab's 13 mitigation problems shows naive retry *without* undo scoring 23.1% against 69.2% with TNR — roughly a 3× difference attributable to the undo mechanism alone. If one safety feature survives a schedule cut, it is this one.

- `FR-16` Blast radius: at most 3 actions per incident and 5 incidents per hour per project, then automation halts and escalates.
- `FR-17` Circuit breaker: if the same `(service, fault_class)` pair is healed more than 3 times in 30 minutes, automation for that pair halts and escalates. This prevents the restart-forever loop on a genuinely broken service.
- `FR-18` Every action shall carry an idempotency key; a duplicate key is a no-op.
- `FR-19` `SIMULATION` mode shall produce a complete plan and a dry-run diff and shall make no write of any kind. `SIMULATION` is the default mode (§5.4).
- `FR-30` **Forbidden mutations.** No action shall delete data, drop a database, scale to zero, run a migration, or change `EMBED_MODEL`. The last is specific to this target: `backend/db.py` infers vector dimension from the embed-model name and executes `DROP TABLE document_chunks CASCADE` on mismatch, so an `EMBED_MODEL` change destroys the corpus. It is on a permanent deny-list, never an allow-list.

**Verification**
- `FR-20` **Fast verification** shall require all three probes to pass: health endpoint, SLO window, and the deterministic quality subset (`FR-07`). Failure of any one triggers rollback. The **full** evaluator (`FR-07a`) is never a gate on a live recovery.
- `FR-21` Verification failure shall trigger the undo stack automatically.
- `FR-22` The system shall verify that the unwind itself succeeded against the recorded pre-state witnesses, and escalate loudly if it did not.

**Audit & learning**
- `FR-23` Every autonomous action shall produce an immutable audit record: incident ID, diagnosis, confidence, proposed action, risk, approver (engine or human), execution timestamp, verification result, outcome.
- `FR-24` Audit records shall be append-only; the API shall expose no update or delete.
- `FR-25` Resolved incidents shall be embedded and stored for similarity retrieval on future incidents.

### 9.2 UX

- `UX-01` The current mode (`SIMULATION` / `APPROVAL` / `AUTONOMOUS`) shall be visible on every screen without scrolling.
- `UX-02` The live incident view shall update without a manual refresh.
- `UX-03` Confidence shall be displayed as a value, never implied by phrasing alone.
- `UX-04` Every claim in a diagnosis shall link to the evidence it came from.
- `UX-05` A pending approval shall show the proposed diff, the sandbox result (or its explicit absence), and the inverse action before the approve control is reachable.
- `UX-06` The console shall be usable in a lecture hall on a projector: legible at 1280×720 downscaled, no information carried by colour alone.

### 9.3 Performance

- `PF-01` Detection latency: under 30s from breach window close.
- `PF-02` RCA latency: under 45s at p95 with a local model.
- `PF-03` Low-risk execution: under 10s from decision.
- `PF-04` Full loop (detect → resolved) for a LOW-risk catalogue fault: under 3 minutes. **Fast verification (`FR-07`) exists to make this achievable; the full evaluation (`FR-07a`) cannot fit and is not in the loop.**
- `PF-05` Console first paint under 1.5s; live updates under 500ms end-to-end.

### 9.4 Platform

- `PL-01` Entire system runs on a developer laptop with 16GB RAM. **One** Ollama and **one** Prometheus are shared between the target and the control plane (`ARCHITECTURE.md` §2.4) specifically to fit this budget.
- `PL-02` **No cloud API key required for any v1 path**, including the live loop and fast verification. The target's existing RAGAS evaluator requires `GEMINI_API_KEY`; it is therefore **not** used by Kavach's live loop, and the research evaluator must offer a fully local scoring path (§17 of the decision log; `FR-07a`).
- `PL-03` **Primary demo platform is Windows 11 with Docker Desktop**, because that is the demo machine. Linux and macOS are supported. The Docker socket mount is the executor's only route to the target, so its behaviour on the actual demo machine is validated in Phase 0, not discovered in Phase 7.

---

## 10. Success metrics

Measured over a scripted run of every **injectable** catalogue fault, 5 repetitions each: **7 faults × 5 = 35 injections.**

The denominator is seven, not eight: `F04` is retired (§6.1) and `F03`'s injector is deferred (§6.4). **Report the denominator alongside every rate.** If `F03` lands later, the run becomes 8 × 5 = 40 and the earlier numbers are restated, not silently replaced.

| Metric | Target | Why it matters |
|---|---|---|
| Detection rate | ≥ 95% | Should be near-solved; a miss here is a bug |
| Localization accuracy (correct service) | ≥ 80% | See §10.2 — report the denominator, the space is small |
| RCA accuracy (correct fault class) | ≥ 75% | Published agents reach 36–46% on an open space |
| **Auto-resolution rate** | **≥ 70% of LOW-risk** | The headline number; published mitigation is 0–55% |
| **False-healing rate** | **≤ 5%** | Verification passed but the fault persisted. The most dangerous metric |
| Rollback correctness | 100% | Every failed verification must restore the prior state |
| MTTD | < 30s | vs. a human baseline of "when a user complains" |
| MTTR (LOW-risk) | < 3 min | The core claim |
| Audit completeness | 100% | No action without a record |

### 10.1 Conditional metrics — the part most projects get wrong

SREGym's finding is that mitigation succeeds 22–62% of the time even when the diagnosis is *wrong*, because an agent can pattern-match a symptom to a fix that happens to work. A headline auto-resolution rate therefore cannot be read as evidence that the RCA engine works. Report both conditionals:

| Metric | What it tells you |
|---|---|
| P(heal succeeds \| diagnosis correct) | How good the repair catalogue and executor are |
| P(heal succeeds \| diagnosis wrong) | How much of the headline number is luck |
| P(diagnosis correct \| heal succeeds) | The one a reviewer will actually ask about |

A high auto-resolution rate sitting next to a high P(heal | wrong diagnosis) means the system is a symptom-matcher with an LLM attached. That is a finding worth reporting honestly, and reporting it is more defensible than hiding it.

### 10.2 Report localization honestly

The target has four actionable services (`backend`, `db`, `ollama`, `frontend`), and most catalogue faults land on `backend` or `ollama`. Localization accuracy against a 4-way choice where the answer is usually the same service is a weak result dressed as a strong one.

**Report it with the denominator stated**, alongside the per-service confusion matrix, and say in the report that the localization task is easy on this target by construction. A reviewer will find this out in one question; stating it first is worth more than the number.

### 10.3 Baselines

**Human baseline:** run the same 35 injections in `SIMULATION` mode and have a team member resolve each one manually, timing it. That is what makes the MTTR number mean something. Without it, MTTR is a number with no denominator.

**Ablation baseline:** run the catalogue with the undo stack disabled. STRATUS's equivalent ablation is the single most quotable result in its paper, and reproducing the shape of it on your own system — even at small scale — is a stronger research contribution than any absolute number you can report.

**Non-LLM baseline:** P2's hardcoded signal→action mapping, measured before the LLM RCA engine existed. This number cannot be recovered later. **Recorded for `F06`:** the deterministic loop and the RCA loop both resolve it correctly, the RCA stage costing ~2.5s — so on this one fault class the LLM does not beat the dict, which is the honest result (`ROADMAP.md` P3).

**Decision-engine comparison:** rule engine vs. shadowed Laya on identical incidents — agreement rate, disagreement cases, and which was right.

---

## 11. Out of scope for v1

Explicitly not built. Listing these protects the schedule.

- **Kubernetes support of any kind.** The target contains `k8s/` manifests and a `kubernetes` dependency; Kavach v1 reads neither (§5.3)
- Multi-cloud / Vercel / Render / Netlify deploy integrations
- Multi-tenancy, user accounts, RBAC, SSO
- Reinforcement learning for adaptive healing policies
- Predictive failure forecasting (time-series prediction of future faults)
- Multi-agent collaboration across distributed incidents
- Edge / IoT deployments
- CI/CD pipeline integration
- Autonomous execution of MEDIUM-risk actions
- Autonomous execution of any `UNKNOWN` failure (§8.4)
- Fine-tuned Laya decision model in the live path; Laya gating any decision at all (§7.1)
- `F04` cache poisoning, and adding a cache to the target to enable it (§6.1)
- `rebuild_index` and vector-index snapshotting (§6.2)
- TimescaleDB (`ARCHITECTURE.md` §5 — plain Postgres in v1, kept additive)
- A trace viewer competing with Langfuse or Phoenix
- Horizontal scaling of the control plane itself
- Any action that deletes data, scales down, runs a migration, or changes `EMBED_MODEL` (`FR-30`)

---

## 12. Known risks

| Risk | Impact | Mitigation |
|---|---|---|
| **Confabulated RCA.** An LLM will produce a fluent root-cause narrative whether or not the evidence supports one. | A confident wrong diagnosis drives a wrong repair | Evidence citation required; `INSUFFICIENT_EVIDENCE` is a valid output; confidence threshold gates action; the eight-class output space is closed, not free-text |
| **Scope creep back toward the synopsis.** The synopsis targets all AI systems, nine layers, multi-cloud, Kubernetes. | Nothing ships | §11 is binding; widening needs a decision record. The synopsis is archived reference material only |
| **Scope creep back toward the target's own ADRs.** `ADR-002` in the target declares Kubernetes mandatory for self-healing. | A reviewer reads it as Kavach's position | §5.3 states the resolution explicitly and is the document to cite |
| **Verification theatre.** "Metrics look fine now" passing as proof. | False-healing, the worst failure mode | Three independent probes, one of which measures output quality, not system health |
| **The demo depends on a local model being good enough for RCA.** | Weak RCA on stage | Eight-class classification with structured evidence is well within a small local model; the prompt is a classification task, not open reasoning. Have an API key path as fallback |
| **Shared Ollama couples the control plane to the target.** | Breaking the target's LLM path blinds the diagnostician | `F01`/`F02` fault only the primary Toxiproxy listener; Kavach's own calls go direct (§6.3). This is a design requirement, not a convention |
| **The target's jitter middleware contaminates every latency baseline.** 10–150ms random on every request. | ~7% noise on a 2s p95; spurious `F02` detections | `CHAOS_ENABLED=false` by default (§5.2 item 7). Fault injection enables what it needs explicitly |
| **The target's RAGAS evaluator cannot be trusted as a signal.** It monkeypatches `PydanticOutputParser.parse` so a parse failure scores 0.0 silently, requires `GEMINI_API_KEY`, runs serially, and uses a different model than the backend. | An SLO built on it partly measures parser failures | Fast verification is a separate, deterministic, local check set (`FR-07`). The RAGAS evaluator is research-only and adapted, not adopted (`FR-07a`) |
| **The target leaks Postgres connections on exception.** `rag.py` releases connections inline, not in a `finally`. | Repeated failed injections exhaust the pool and produce a spurious `F05` mid-demo | Known and documented. Fixing it is a genuine bug fix in the target but sits outside the §5.2 addition list — it needs its own decision |
| **Windows demo machine.** Docker socket semantics, `host.docker.internal`, and the nvidia GPU reservation all differ. | The executor's only route to the target may not mount | `PL-03`; validated in Phase 0 |
| **Sandbox cloning is harder than it looks** (ports, volumes, state). | `F-SBX` slips | P1, not P0. The approval path works without it |
| **Four people, one semester.** | Over-commitment | The P0 set is 13 features over 8 faults. Everything P1 and below can be cut and the demo still works |
| **A generated repair is the highest-risk thing in the system.** `apply_patch` (§6.2) lets the model author content rather than select an action, which is the one place the closed-vocabulary argument does not apply. | A wrong patch is not a wrong *choice* — it is arbitrary content reaching a file | Six constraints in `ARCHITECTURE.md` §6.2.1, each a deterministic check: HIGH tier fixed by the action, manifest-declared paths only, git revert as the inverse, mandatory sandbox, diff budget, deny-list checked on path and content. **Never autonomous in v1.** It is also sequenced last on purpose — it cannot be built before the safety engine and the sandbox both exist, and attempting it earlier is the failure mode to refuse |
| **Canary deployment is undecided, and the workload cannot support it.** The north-star lifecycle (`ARCHITECTURE.md` §1.5) places a canary stage between the sandbox and verification. | A diagram that implies a capability Kavach does not have, and cannot have against this SUM | **UNRESOLVED — deliberately not in committed scope.** The reference workload runs one backend container with no traffic splitting; a real canary needs a second instance and routing control, neither of which is inside the eleven permitted target additions (§5.2). Decide explicitly before it appears in any report or slide. Until then it is drawn as a future stage and never as a feature |
| **Aspiration diagrams drifting into capability claims.** The north-star material contains a fleet dashboard mockup with figures — MTTR 2.4 min, repair success 91%, 17 auto-healed — and a tool layer naming Kubernetes and runbooks. | **Fabricated results in a report.** The worst outcome available to this project | Those figures are **placeholders and have never been measured**. The only real numbers are 20/20 `F06` inject-heal cycles, 3/3 RCA approvals, and a one-fault P2-vs-P3 comparison (`ROADMAP.md`). Kubernetes is a locked non-goal (§5) and runbooks are not specced at all. Every stage in `ARCHITECTURE.md` §1.5 carries a build status for exactly this reason |
| **The reference workload's corpus drifted twice, in opposite directions, and nothing detected either time.** Observed 2026-10-04: **162 chunks / 3 files** - a third document, `TY Syllabus_CSE_AI_AY(26_27) SEM I - Final (1).pdf` (132 chunks), had been added. Observed 2026-10-16 after a target database reset: **13 chunks / 1 file**, `919.pdf` alone, chunk ids restarting at 1, so `document_chunks` had been recreated rather than edited. `1662.pdf` - one of the two papers the fast-verification set was built on - was gone, and `fv-01` reads from it. | **It made the fast-verification set report FAIL on a healthy system, which void every quality number downstream of it.** Measured 2026-10-16 on the 13/1 corpus, clean target, `rerank_threshold=0.35`: `fv-01` failed all three checks - `keyword=False non_refusal=False sources=False`, meaning *zero chunks retrieved* - for set result **2/3, 67%, `passed=False`**, and **308.5s** cold / **56.8s** warm against a 120s budget. The concrete consequence was that **no F06 cycle could return RESOLVED**: the repair executed correctly and post-repair verification then failed for a corpus reason, so the loop unwound and escalated. The P5 gate claim was still proven on that corpus, because park / write-nothing / execute-on-approve are independent of `fv-01`; the end-to-end heal verdict was not. | **RESOLVED 2026-10-16, on explicit approval, by the narrowest available fix.** `1662.pdf` was re-ingested and nothing else: **17 chunks, ids 14-30**, restoring the corpus to **30 chunks / 2 files** - an exact match to the `corpus_fingerprint` in `fast_set.yaml`, to §5.1, and to `kavach.yaml`. Pre-state was captured before the write. **Nothing was re-baselined, no keyword was edited, no threshold was touched, and the syllabus PDF was deliberately NOT restored.** The documented baseline is reproducible again: three consecutive set runs returned **3/3, 100%** at **31.0s** (cold, Ollama model load), **18.9s** and **19.5s** warm, against the originally measured 18.1s mean. That the numbers returned to baseline is itself the evidence that the drift was the only cause. **One finding from this is NOT fixed and is carried to P6:** no check compares the live corpus against the manifest fingerprint. The loop's corpus guard only compares before/after *within* one incident, so absolute drift between sessions stays invisible, and the fingerprint is written down but never asserted. A preflight check doing that comparison would have caught both drifts on the first run after each, and still does not exist. |
| **Detection reads a ten-minute window, so a fault injected seconds before the loop runs is invisible - and the demo script does exactly that.** Found 2026-10-16, after the corpus was restored. Every detector signal is a `rate(...[10m])`, so it reports on the last ten minutes rather than the last ten seconds. Three collapsed queries arriving after a healthy baseline run left `kept_chunks` at a ten-minute mean of **2.0** against a **1.0** floor - measured, from `increase(ragapp_retrieval_kept_chunks_count[10m]) = 12.4`: nine healthy samples at ~2.7 plus three collapsed at 0. The loop answered `INSUFFICIENT_EVIDENCE` and refused to repair. | **This is the window being honest, not a false negative**, and it is the correct refusal: on a ten-minute average, grounding really was healthy, and a detector that fired anyway would be the symptom-matching failure this project exists to avoid. The risk is to the **demo**, not the design: inject on stage, run the loop immediately, and Kavach correctly does nothing. Worth noting too that **every F06 detection measured earlier on 2026-10-16 was helped by the broken corpus** - with `fv-01` retrieving zero chunks on every run, the window was already half-collapsed before any injection, so detection fired more readily than it will on a healthy baseline. | **Handled in the harness, open for the demo.** `harness/p5_gate_live.py` no longer sleeps a fixed 25s; `drive_until_detectable()` puts real fast-set traffic through the faulted system - each request returning the silent 200 that *is* the fault - and polls the detector's own `kept_chunks` signal until it crosses the floor, bounded at 8 rounds, asserting rather than hanging if it never does. That is a test precondition, never part of the claim: Kavach still has to detect, diagnose and repair unaided. **RESOLVED 2026-10-18 — and the framing below was wrong.** See the closing note at the end of this row. A shorter window is NOT a free change - it trades detection latency against false positives on a noisy workload, and the current 10m value was derived from the measured healthy baseline. Decide before the P8 rehearsal, not on stage. **THIRD OCCURRENCE, 2026-10-16, and the cost is now structural.** It has bitten three ways: a fixed sleep being too short (fixed in the harness); `F01`'s error ratio carrying residue across incidents at `[5m]` (fixed by shortening to `[2m]`, measured clean at rest and 1.0 under a real outage); and now **one fault's harness poisoning another's window**. Running the `F06` gate immediately after the `F08` harness, the grounding average started at **2.61** rather than ~2.0, because `F08` leaves grounding entirely INTACT - that is its signature - so its run fills F06's ten-minute window with healthy samples. Eight driven rounds decayed it only to 1.49 and the harness refused to proceed. The bound was raised to 18 rounds, which is papering over it: **~5 minutes of driven load to make one fault detectable is not a demo, and it is not a measurement protocol either.** The `F06` detector's `[10m]` windows mirror `kavach.yaml`'s declared `window_s: 600` for `retrieval_similarity_p50` and `empty_context_ratio`, so unlike the F01 fix this one **cannot be shortened in the detector alone without diverging from the manifest contract** - it is a spec change and needs an explicit decision. Note also that **`F08` is unaffected**: its signal is a config comparison read at run time, so it needs no warm-up at all, which is evidence that the problem is the window rather than the architecture.

**CLOSING NOTE, 2026-10-18. The claim that this could not be fixed in the detector was wrong, and checking it took one grep.** F06 reads three retrieval signals at `[10m]`. Two of them — `similarity_p50` and `empty_context_ratio` — do mirror a declared `window_s: 600` in `kavach.yaml`, and shortening those would be a spec change. **The third, `kept_chunks_mean`, has no SLO in the manifest at all**: `kept_chunks` appears there exactly once, as the denominator inside `empty_context_ratio`'s expression. There is no declared window for it and therefore no contract to diverge from — the same situation as F01's error ratio, which went `[5m]` → `[2m]` on the same reasoning. And `kept_chunks_mean` is the signal that **gates** the claim: `similarity_p50` must stay *healthy* during an F06 (that is what separates a bad rerank filter from broken embeddings), so a long window on it is correct rather than merely tolerable.

Measured live across five candidate windows (`harness/window_sweep_f06.py`, artifacts in `harness/reports/`):

| window | at rest | detects fault | forgets a prior fault |
|---|---|---|---|
| 30s | healthy | 36.5s | 19.1s |
| **1m** | healthy | **55.0s** | 19.1s |
| 2m | healthy | 91.9s | 19.1s |
| 5m | healthy | 202.5s | 96.7s |
| 10m | healthy | **92–241s** | 19.1s |

No window false-positives on a drained healthy system; every one reads 2.0–4.0 against the 1.0 floor. **The case against `[10m]` is the spread**: three runs measured 106s, 92s and 241s, because its latency depends on how much healthy traffic preceded the fault — which *is* the cross-fault contamination described above. 30s and 1m were consistent in every run.

`[1m]` chosen over the faster 30s on the precedent this document already set for F01 — sample headroom. A cold fast-set round takes 33.9s, so a 30s window can hold less than one full round and `rate()` needs two samples; sparse, it returns `None`, which the detector correctly reads as missing evidence rather than zero. Safe, but blind at the moment it is asked.

**Result: `p5_gate_live.py` now reaches detection on round 1, about 21 seconds, where it previously needed up to 18 rounds and roughly five minutes. 13 of 13, full vertical proven.** Two duplication hazards were closed at the same time: `rca/evidence.py` carried its own copy of the query and would have shown the model a ten-minute average while the verdict rested on a one-minute one, and `p5_gate_live.py` carried a third copy and would have waited on a signal the detector no longer reads. The harness now imports the detector's query, and two tests pin the remaining pair together and assert the manifest-backed windows stay at `[10m]`.

**A methodological error is worth recording too.** The first version of the sweep reported a false positive at *every* window including 30s. It was measuring residue from the previous run's injection — fast set at 100% while `kept_chunks` read 0.000 — not steady-state noise. That is the same conflation as F08's harness folding `broke` into its pass condition. The sweep now drains first and reports recovery separately, which turned the bug into the more useful number: how long each window takes to forget a fault. |
| **A stochastic symptom cannot be injected deterministically, three repetitions is not enough to notice, and I then measured the wrong thing.** `F08`'s symptom is *generated token count*, which varies on this model. The sweep that chose `max_tokens=2` had already rejected 4 as non-deterministic using three repetitions, then certified 2 on the same three. **Pooled over 50 injections the symptom manifests 46 times = 92%** (18/20 then 28/30; the gap between those is sampling noise, not change). Every alternative injector was tested and closed: `llm_model` → an embedding model gives error ratio 0.81 and collides with `F01`; `llm_model` → `llama3.1` or `qwen2.5:7b` answers correctly and injects nothing; `chaos_enabled` is 10–150ms of jitter; `llm_timeout_s` is latency-shaped and belongs to `F02`. | **CORRECTED: this does NOT fail acceptance criterion 1, and recording that it did was my error.** The criterion is *"injector is deterministic, reverts cleanly, 20 cycles stable"*, and §5.2's own gloss of the last clause is *"20 cycles leave the stack identical to the start state"*. Measured 30/30 on exactly that, with the stack identical. The earlier FAIL came from my harness folding a `broke` check — did the TARGET collapse — into the same pass condition, which made a stochastic symptom look like a flaky injector. **The lesson that survives is real and wider:** `f06_retrieval_collapse.py`'s claim that "results were identical across reps at every value" holds for the reranker and does NOT generalise to anything downstream of generation, so any sweep over a generated quantity needs cycle-count evidence rather than three reps. | **RESOLVED as a reporting change, not a tuning change.** The harness now reports injector determinism and symptom manifestation separately, and the 92% is published with its denominator rather than hidden inside a pass/fail it was never part of. Two fixes were available and both refused: `max_tokens=1` passes 30/30 and is the degenerate boundary the sweep already rejected, and weakening `broke` to "≥2 of 3 fail" is lowering a bar to reach it. **`F08` therefore stands at 7 of 8.** |
| **SUPERSEDED 2026-10-17 — see the row below; the measurements behind this were void.** **The RCA layer cannot diagnose `F08`, on either available model, and the first two causes I recorded for it were both wrong.** Four measurements: retrieval-only prompt → `F06` ×10; prominent-`F01` prompt → `F01` ×10 at confidence 1.0; symmetric table + fixed evidence frame → `F06` ×10 at 0.5; same, on **`qwen2.5:7b-instruct`** → `F06` ×10 at **0.95**. The last run's reasoning is the clearest evidence: it correctly labelled all nine metrics, correctly read `kept_chunks_mean = 2.6667 (healthy)` and `empty_context_ratio = 0.0 (healthy)`, and then concluded *"chunks are being discarded by the rerank filter"* — contradicting the evidence it had just recited — while citing no config evidence at all. | **CORRECTED TWICE.** I first recorded this as the model reciting a baseline from memory; it was copying the prompt's own worked example. I then recorded it as prompt bias; that was real but secondary. **The larger cause was that the evidence frame carried six live settings and exactly one baseline**, so the comparison that defines `F08` was absent and the model was being blamed for evidence it had never been shown — the same error as blaming it for proposing `"none"` when `switch_llm_endpoint` was missing from its output vocabulary. Fixed in `rca/evidence.py` (every `EV-C` line now carries its known-good, marked `<-- DIFFERS`), verified rendering, **and it did not fix the diagnosis.** A larger model made it worse: same wrong class, nearly double the confidence. | **UNRESOLVED, and now believed to be a model limit rather than a plumbing one.** Checked rather than assumed: `F01`'s ≥8/10 was measured under the prompt that privileged `F01`, so it could have been the same attractor — re-measured under the symmetric prompt it is **9/10, 9/10 approved**, so the model genuinely discriminates `F01`, whose signal is blunt. `F06` was deliberately not re-measured because the model *defaults* to `F06` and the number would pass trivially; by the same argument **P3's banked 3/3 for `F06` was taken when `F06` was the only implemented class and should carry that caveat in the report.** Options: publish per-class RCA accuracy honestly including the 0/10; add a validator rule that re-reads each cited numeric claim against the frame (cheap, additive, would have caught the earlier transposition); or scope the research claim to the classes where discrimination is measured rather than asserted. **The deterministic cross-check rejected all 40 wrong diagnoses, which is the architecture's case made four times over.** |
| **A fix verified in one call path and measured in another is not verified, and that mistake invalidated four published measurements.** `rca/evidence.py` was changed so every `EV-C` line carries its captured known-good marked `<-- DIFFERS`, and the change was real and verified rendering — through `api/runner.py`, the only caller that passes the new `baseline_settings` and `baseline_config_hash` arguments. **`rca_f08_live.py`, which produces the number in the acceptance table, was never updated.** So all four `F08` RCA measurements, including both models, were taken against a frame showing the model `max_tokens = 2` with nothing whatsoever to compare it against — the exact defect those runs existed to re-test. Found 2026-10-17 only because `rca_f07_live.py` needed the same evidence and the omission became visible by comparison. | **The conclusion drawn from those runs — *"now believed to be a model limit rather than a plumbing one"*, and *"a larger model made it worse"* — was false, and it was the kind of false that ends up in a report.** It had already survived two earlier corrections to the same row, which is what makes it worth recording as a process risk rather than a bug. | **RESOLVED 2026-10-17 and re-measured. Both live RCA harnesses now pass all three baselines and assert the frame marks the injected fault `<-- DIFFERS` *before* diagnosing**, so a frame carrying no evidence of the fault fails the run instead of being silently diagnosed. On the fixed frame: `F08` **10/10** and `F07` **10/10** on `qwen2.5:7b-instruct`, both all-approved; `llama3.2` **0/10** on both, defaulting to `F06` each time. `F08` therefore moves to **8 of 8** and the "model limit" reading is withdrawn. What replaces it is better evidence, not weaker: with a correct frame these classes are diagnosable, and **model capacity rather than evidence quality** is what separates success from failure. The standing rule is now: measure in the path you fixed, and make the measurement assert on the evidence it depends on. |
| **The default RCA model cannot diagnose either config-driven fault class.** `llama3.2` (3B) returns `F06` in 10 of 10 runs for both `F07` and `F08`, on a frame verified to carry the distinguishing evidence. `qwen2.5:7b-instruct` returns the correct class 10 of 10 on the identical frame. | Two of the four implemented fault classes would reach the operator as an escalation rather than a diagnosis, on the model the demo actually runs. The repair still cannot fire wrongly — the deterministic cross-check rejected **20 of 20** of the small model's wrong answers — so this is a capability gap, not a safety one. | **RESOLVED 2026-10-18 — and it was a reversion, not a new decision.** `ARCHITECTURE.md` §2.4 already documents `qwen2.5:7b-instruct` as the default and permits `llama3.2` only *"to reuse an already-resident model when memory is tight"*. `.env` had deviated to `llama3.2` on a VRAM argument that has since expired: qwen is already pulled on this machine, so the 4.7GB download it cited is not a cost, and 40 measured RCA runs completed on it here at 9.5–13.1s mean. What forced the issue was `llama3.2` failing **F06's own live gate** — it returned confidence 0.50 with `candidate_repair: "none"`, the cross-check correctly rejected it, and the full vertical could not complete. A demo whose vertical does not finish is a worse demo than one that is 3s slower. `.env` now carries the documented default and the gate is 13 of 13 on it. **The `llama3.2` failures are kept, not discarded** — they are in `harness/reports/` and are this project's best evidence of the cross-check working, and they are better shown as a deliberate scenario than as a demo that breaks. |
| **`F09` token blowout cannot be injected through anything Kavach is permitted to touch, and three measured mechanisms say so.** The catalogue defines F09 as tokens per request at roughly 3x baseline. Measured 2026-10-18 against the live target, tokens per request taken as an exact counter delta over a known request count rather than a rate window: `rerank_threshold` → 0.0 gives **1.20x** (the retriever fetches a fixed top-k *before* reranking, so dropping the threshold adds one chunk, 2.8 → 3.3, not a context explosion); three verbose-prompt variants give **0.87x, 1.17x and 1.01x** at 100% fast-set pass (the retrieved context dominates the token count, so a longer completion adds a few hundred tokens to a ~700-token prompt, and the model does not obey "write 500 words" anyway); `max_tokens` is a **ceiling** and can cap tokens but never force more. `chaos_enabled` is jitter and `llm_timeout_s` is latency, which exhausts `control_interface.settable`. | A fifth fault class would have to be either **contrived** — an injector that games the metric without modelling the fault — or **bought with a twelfth permitted target addition** (`top_k` in the control interface, against §5.2's cap of eleven). The first is the thing this project forbids itself; the second is a boundary change for a class that adds little the viva will ask about. | **CLOSED 2026-10-18 as not injectable, with the measurements published rather than the class quietly dropped.** `ROADMAP.md`'s week-10 checkpoint already drops `F02` and `F05`; this closes `F09` on evidence instead of on schedule. The implemented catalogue is **`F01`, `F06`, `F07`, `F08`** — four classes including one pair (`F07`/`F08`) that is behaviourally identical and separable only by which artifact drifted, which is a harder discrimination test than a fifth easy class would have been. **If F09 is ever wanted, the honest route is `top_k`**, not a prompt trick: retrieving too much context is the real-world cause of token blowout, and it would make F09 the most realistic fault in the catalogue rather than the most contrived. That needs ADR 0009 and a target change. **A method note from the same session:** the first F09 sweep used `rate(...[2m])` while each candidate ran only ~34s, so every reading still contained the previous candidate's requests and the baseline alone read 728 then 929 minutes apart. Counter deltas replaced it. That is the third time in this project a windowed metric has been measured over a window shorter than its own contents. |
| **`F07` and `F08` are behaviourally indistinguishable, which is a research asset and a measurement hazard.** Both produce the same fast-set shape — the model answers, the answer is grounded, the keyword is missing, the endpoint and retrieval metrics are entirely healthy. They separate on exactly one thing: whether the artifact that moved from its captured known-good was a prompt file (`EV-C08`) or a settings key (`EV-C01`–`EV-C06`). | A catalogue where every class has a distinct symptom does not test discrimination at all, so this pair is where the diagnosis claim is actually worth something. The hazard is that an injector drifting into the *other* class's symptom shape would be invisible — and a prompt that induces a refusal does exactly that, because `rag.py` suppresses the `**Sources:**` block on a fallback answer, producing `F06`'s signature. | **HANDLED in the injector, and the handling is asserted rather than assumed.** `assert_symptom_shape()` fails any injection that produces a refusal or loses the sources block, and it runs on every cycle of the stability harness and before every RCA measurement — not once at the start. It caught the first `F07` injector, which changed the file correctly and degraded nothing at all. The detectors cannot collide by construction: `F08` compares `settings`, `F07` compares `prompt_version`, and the target computes `config_hash` from runtime config alone, so a prompt edit leaves `F08`'s entire input identical to baseline. Tested from both sides in `tests/test_f07_prompt.py`. |
| **The prompt handed the model a complete worked answer, and the model returned it verbatim onto the wrong incident.** Observed 2026-10-16 on the first live `F01` run with real `llama3.2`. Deterministic detection said `F01`; the model said **`F06` at 0.9 confidence**, reporting *"EV-M01 shows similarity at 0.658 which is healthy"* when `EV-M01` was `nan`, *"EV-C01 shows the threshold at 0.999 against a baseline of 0.35"* when nothing had touched the threshold, and ruling out `F01` with *"EV-M06 shows llm_error_ratio 0.0"* when `EV-M06` was `1.0`. **CORRECTED CAUSE:** this was first recorded here as the model reciting this document's published baseline from memory. It was not. Every one of those strings - the class, the 0.9 confidence, the three cited ids, both sentences of reasoning and the `F01` rejection - was copied **verbatim** from a fully-formed F06 diagnosis that `diagnose.txt` carried as an illustration of the output shape, under a line saying it showed "the SHAPE, not the answer". A 3B-class model given a complete, plausible, correctly-formatted answer returns it. | **The refusal is still the thesis; the cause was more mundane and more fixable than first recorded.** `validate.py`'s `deterministic_agreement` rule rejected the diagnosis and the incident escalated without acting, which remains the strongest single piece of evidence for pairing a deterministic detector with an LLM. But the honest reading is that the prompt caused the failure, not the model's imagination - and **getting the cause wrong in a research document is itself the risk**, which is why the correction is recorded here rather than silently edited. Two real gaps sat behind it: the prompt's discrimination section covered only the retrieval faults and never named the F01-versus-F06 trap, and rule 3 named `rollback_config` as the only repair - so even a correct F01 diagnosis would have been rejected for naming the wrong one. | **FIXED, and measured rather than asserted.** (1) The example is now a skeleton that **fails validation by construction** if returned unchanged: placeholder ids fail the cited-evidence rule, `confidence: 0.0` fails the floor, `candidate_repair: "none"` fails the repair match. (2) The prompt now names the trap explicitly - an outage stops the query being embedded, so grounding collapses while `similarity_p50` stays healthy-looking as a **stale** ten-minute quantile - and says to settle the endpoint question first. (3) The repair table is **injected from the detector registry** by `build_prompt()` rather than hand-written, so it cannot go stale when a fault class is added. (4) `rca/evidence.py` no longer shows a `nan` at all. Three regression tests assert the leaked strings are gone, the trap is named, and the table is registry-derived. `harness/rca_f01_live.py` measures the ROADMAP criterion (>= 8 of 10 correct) and carries a canary for the copied strings. **Still open:** no validator rule re-reads a cited numeric claim against the frame, so a fabrication naming the right class would still pass with invented reasoning attached. |
| **The reference workload's health endpoint reported on a configuration the application was no longer using, so a successful F01 failover read as unhealthy.** Found 2026-10-16 by performing a real failover. After Kavach switched `llm_base_url` from `toxiproxy:21434` to the clean `toxiproxy:21435`, post-repair verification measured **`quality_ok: true`, `pass_rate: 1.0`, all three cases passing in 19.78s** - the application was serving correct, grounded answers - while **`health_ok: false`, `/healthz -> HTTP 503`**. Cause: `backend/main.py::_check_ollama()` read `os.getenv("OLLAMA_BASE_URL")`, fixed at container start, while `backend/embeddings.py` and `backend/rag.py` - the paths that actually serve queries - both read `runtime_config.get("llm_base_url")`. The health check was the only caller bypassing the target's own runtime-config abstraction. | **It made `F01` unable to reach RESOLVED, and the gate was right to refuse.** Verification requires health AND quality, and relaxing that to accept a 503 would be accepting a target that reports itself down - exactly the false-healthy verdict this project forbids. | **RESOLVED 2026-10-16 as permitted target addition 11, `docs/decisions/0007`, on explicit approval.** `_check_ollama()` now reads the runtime setting like every other caller: one line, and byte-identical at startup because `runtime_config` seeds `llm_base_url` from the same `OLLAMA_BASE_URL` with the same default. **The probe did not get weaker** - verified in both directions on the live stack: with the primary listener disabled and the app still pointed at it, `/healthz` returns **503**; once failed over to the backup it returns **200**. The rejected alternative was a per-fault verification profile treating health as advisory for `F01`, which would have weakened the one check that catches a repair satisfying the quality probes while the service is down. §5.2's list grew from ten to eleven, and every document citing the count was updated - the boundary is only a boundary if its growth is visible. |
| **A restart resets the safety engine's counters.** The five-starts-an-hour blast radius and the circuit breaker (`safety/limits.py`) are in-memory, and the API process restarts on every `make up`. Found 2026-11-13 while writing ADR 0028. | After a restart the gate allows up to five more starts in an hour that may already have had five, so a restart widens a safety limit | Not mitigated. ADR 0028 settles stale incident rows and restores only a stricter mode, and leaves this open on purpose: the fix (rebuild both from the audit log at startup) changes the safety engine and gets its own review. Until then, do not restart the API to get past a paced bench. |
| **A baseline can be saved as healthy while an SLO returned no data.** Code review 2026-12-08, finding 7. A missing corpus count now refuses the capture (`_healthy` in `onboarding/baseline.py`), which closes the Prometheus-down case, where `None == None` passed the corpus check. A missing SLO is still only recorded in `problems`: the 2026-10-17 simple-rag capture, which Kavach selects as known-good, came from a healthy system with 3 of 8 SLOs returning no series. So a capture taken while F02 is active and the latency SLO is empty can still be saved as healthy. | A slow system recorded as the known-good, which every later comparison inherits | **Done:** corpus readings fail closed. **Open, by the owner's choice on 2026-12-08:** missing SLOs block only once the SLO queries return a series on an idle healthy target, or the capture adds a latency budget |
| **The control-plane API has no login, so the approval gate holds only against people who cannot reach it.** Security audit 2026-12-08. Every mutating route (`/v1/loop/run`, `/v1/mode`, `/v1/auto-check`, approve, reject) accepts anyone, and the audit log records the caller as "operator". `permit()` still applies the allow-list, deny-list, blast radius and breaker, so the exposure is unapproved *allowed* actions, not arbitrary ones. Also open: `/v1/ws` has no Origin check and approve/run are body-less POSTs, so a web page open on the operator's machine could approve a parked plan (browser-dependent); the target's admin token and Kavach's Postgres password are still the published defaults; `run_once()` skips `permit()` when `safety` or `policy` is None (only `harness/rca_f06_live.py` calls it that way; AGENTS.md rule 1); the audit chain has no external anchor, so truncating it still verifies. | An unapproved heal recorded as an operator's, which is the paper's central claim | **Done:** every port in `infra/docker-compose.yml` and `infra/sandbox-compose.yml` bound to 127.0.0.1, which closes the network route (target OTLP via `host.docker.internal` tested still working). **Open, by the owner's choice on 2026-12-08:** API token, Origin check, token and password rotation, making `permit()` mandatory in `run_once()`. Until then the claim is scoped to a single-operator machine with no hostile local web content |

---

## 13. Resolved decisions

These were open questions in the previous draft. They are now decided; recorded here so they are not reopened.

| Question | Decision |
|---|---|
| Does the golden eval set live in the target repo or in Kavach? | **The fast-verification set lives in Kavach**, declared in `kavach.yaml`, because it must be deterministic, local, and independent of the target's RAGAS harness. The target's 40-case `evaluation_dataset.csv` is the source material for it and remains the basis of the research evaluator |
| Is prompt versioning Kavach's responsibility or the target's? | **The target versions prompts in files; Kavach reads their git history.** This is §5.2 addition 6 — the two prompts move to `prompts/*.txt`, loaded at request time, and the prompt version is the git SHA of that directory |
| How is the human notified outside the console? | **Console-only for v1.** A webhook is priority P2 |
| Is TimescaleDB required? | **No.** Plain Postgres + pgvector in v1; the schema is written so Timescale can be added later if telemetry volume justifies it (`ARCHITECTURE.md` §5) |
| One Prometheus or two? | **One**, in the control plane, scraping both the target and Kavach. The target's bundled Prometheus is moved behind a compose profile (`ARCHITECTURE.md` §2.4) |
| One Ollama or two? | **One**, the target's. Kavach's RCA calls route to it directly, bypassing Toxiproxy (§6.3) |
