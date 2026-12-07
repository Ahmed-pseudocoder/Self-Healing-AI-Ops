# ADR 0037 — Agent Zero as a target: a tool-using AI agent

**Date:** 2026-12-08
**Status:** **Accepted** by the owner 2026-12-08.
- It depends on ADR 0035.
- It is scheduled after Fabric (ADR 0036), and has a stop condition (Decision, step 0).

## Context

**What it is.**
- **Project:** `agent0ai/agent-zero`, MIT licence. Checked out at `a6e41ca` (2026-11-20) in
  `EDI/targets/agent-zero`.
- **Language:** Python.
- **A general-purpose autonomous agent:** it plans, calls tools and runs code in its own container,
  with a web UI.
- **Pre-existing and widely used:** it was not written for this project (ADR 0002).
- **Why it matters for the claim:** an agent is the kind of AI application furthest from a RAG
  pipeline. Healing one makes the strongest case that Kavach is not RAG-specific.

**Checked in its code (2026-12-08):**

| Contract need | In Agent Zero | Gap |
|---|---|---|
| LLM endpoint we can redirect (F01, F02) | LiteLLM with a configurable `api_base` (`models.py`); Ollama selectable | None: point `api_base` at a Toxiproxy listener |
| Prompts in git (F07) | 71 markdown files in `prompts/`, in the repository | None |
| Runtime settings (F08) | `usr/settings.json`, with `settings_get` / `settings_set` API handlers | **Shape only**: the contract's `/v1/admin/config` must be mapped onto these |
| External calls | `api_message`: `message` / `context_id`, protected by an API key (the `mcp_server_token` setting) | Wrap it as `POST /v1/chat` |
| `/healthz`, `/metrics` | None | **Missing** |
| Non-RAG | A memory plugin (`plugins/_memory`, FAISS) recalls past conversations. It has `memory_recall_enabled`, and plugins can be disabled | **Disable it for the study** |
| Docker | Image based on `kalilinux/kali-rolling`, with PyTorch and FAISS (`requirements.txt`), several GB | Heavy: run it as the only target, with a memory limit |

## Two problems a RAG app did not have

1. **Health checks.**
   - **The problem:** an agent's answer can take a different number of steps and tool calls each
     time, so its wording and latency vary more than a RAG answer. Kavach decides "healed" from 3
     fixed questions whose answers must contain a keyword, and an unstable check would make every
     verification untrustworthy.
   - **Its own requirement:** before any fault is injected, each case must pass in at least 19 of
     20 runs on the healthy agent.
2. **Memory.**
   - **The problem:** with recall on, answers depend on earlier conversations, so run 7 would not
     face the same system as run 1, the problem ADR 0005 fixed for connection leaks.
   - **The fix:** recall and memorize are disabled, and each fast-set and bench request uses a fresh
     context.

## Decision

**Step 0: a stop condition.** The order is:
1. The fast set is designed and probed first.
2. If no 3 cases reach 19/20 on the healthy agent, **Agent Zero is not benched**.
3. That outcome is recorded here as a result, not worked around.

It is a real finding about agents, but it is not a reason to loosen the 19/20 bar (`AGENTS.md`: a
measurement that fails is the result).

**If it passes,** Agent Zero is onboarded for **F01, F02, F07 and F08**, the same classes as Fabric.

**Where the changes live.** On a local branch `kavach/ops` of the checkout, never pushed upstream.

**The additions, a closed list:**

| # | Addition | For | Touches Agent Zero's logic? |
|---|---|---|---|
| 1 | `GET /metrics`: contract series, with LLM calls counted by a LiteLLM success/failure callback (`ragapp_llm_requests_total{operation,outcome}`, the latency histogram) plus HTTP request metrics | Detection, evidence | No. A callback and a route |
| 2 | `GET /healthz`: checks the LLM at the **runtime** `api_base` | Preflight, verification | No |
| 3 | Token-gated `GET`/`PUT /v1/admin/config`: maps the settings Kavach acts on (`llm_base_url` = the chat model's `api_base`, `llm_model`, generation parameters) onto `settings_get`/`settings_set`, plus `config_hash`, `prompt_version` and prompt contents | F01/F02 failover, F08, F07 detection | No. Calls the existing settings API |
| 4 | `POST /v1/chat {question} → {answer}`: one message in a fresh context through `api_message`, with a time cap | Fast set, bench traffic | No. A wrapper |
| 5 | Memory recall and memorize disabled by configuration | Repeatability | No. Settings only |
| 6 | `docker-compose.yml`: Agent Zero; Toxiproxy with two listeners in front of the host's Ollama; a container memory limit; **no Docker socket and no host mounts** except its own `usr/` volume | F01/F02 injection point, isolation | No. Compose only |
| 7 | `kavach.yaml` and `fast_set.yaml` (`require_sources: false` on every case) | Onboarding contract | No |

**The model:** `llama3.2` via Ollama, held constant with the other targets.
- **A known caveat:** small local models make tool calls less reliably than large ones.
- **If** the agent cannot complete the fast set with `llama3.2`, the step-0 stop condition decides.
  A different model is chosen only by amending this ADR.

**Safety.**
- **Agent Zero runs code, but only inside its own container.** That container gets no Docker socket
  and no host paths (addition 6).
- **Kavach's usual rules apply:** it acts only through the contract endpoints and the declared
  services in the manifest. The ownership check (`ARCHITECTURE.md` §6.3) applies unchanged.

## Rejected

- **Leave memory on.** Every run would change the system the next run is measured on.
- **Loosen the healthy bar for the agent.** A check that passes a broken agent would make
  "verified resolution" meaningless.

## Consequences

- **If it passes,** the paper can show Kavach healing an autonomous agent with the same control plane
  and the same gate. That is the strongest generality result the project can get.
- **If it fails step 0,** the paper reports why. Agents' nondeterminism makes keyword-based
  verification unreliable, which is itself a finding about verifying AI agents.
- **The heaviest target:** a multi-GB image, slow on a CPU-bound laptop. Its benches run with no
  other target up.
