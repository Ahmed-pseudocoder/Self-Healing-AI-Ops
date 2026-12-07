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
