# ADR 0037 — Agent Zero as a target: a tool-using AI agent

**Date:** 2026-12-08
**Status:** **Accepted** by the owner 2026-12-08. **Closed by result 2026-12-09:** step 0 failed with both models; Agent Zero is not benched.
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

## Result: step 0 with `llama3.2` (2026-12-08, Victus)

**Agent Zero is not benchable with `llama3.2`. The stop condition is met.**

- **Setup:**
  - additions 2, 4, 5 and 6 only, on the target's `kavach/ops` branch at `744d881`;
  - `llama3.2` through Toxiproxy's primary listener;
  - `num_ctx` 16384.
- **The prompt was not cut off.** Ollama loaded a 16,384-token context, Agent Zero's prompts were
  9–11k tokens, and Ollama logged `truncated = 0` on every call.
- **Probe:** `harness/probe_fast_cases.py`, 3 rounds of 5 candidate cases
  (`harness/agent_zero_candidates.yaml`), scored by the fast set's own rule. Report:
  `harness/reports/agent-zero-probe-step0-llama3.2.json`.
- **1 of 15 runs passed.** Only az-01 passed, once. The failures:

  | Failure | Runs |
  |---|---|
  | The canned greeting ("Hello! I'm Agent Zero…") instead of the task | 9 |
  | Echoed a block of its own system prompt | 1 |
  | Agent Zero stopped after 5 badly formatted replies | 2 |
  | No answer within 180 s | 2 |

- **Every case failed at least 2 of 3 runs,** so none can reach 19/20 over 20 runs.
- **Reading:** the question reaches the agent, since one run answered it. Most of the time the
  3B model copies the greeting example in Agent Zero's ~10k-token instructions instead of acting.
  The limit is the model, not the setup.
- **For the paper:** this is a finding in its own right. A 3B local model cannot reliably drive a
  general-purpose agent framework, so keyword verification of such an agent fails at the
  healthy baseline, before any fault exists.

## Amendment 1 (2026-12-08): probe `qwen2.5:7b-instruct`

**Decided by the owner on 2026-12-08,** after the result above.

- **The change:** step 0 is repeated with `qwen2.5:7b-instruct`. It was already on the Victus,
  so nothing is downloaded. Everything else is unchanged:
  - the same five candidates;
  - the same 19/20 bar;
  - the same additions, with only the preset's model name changed.
- **The cost, stated:** if Agent Zero qualifies, it is benched on a different model from
  `simple-rag` and Fabric (`llama3.2`).
  - Its numbers compare Kavach across application kinds, not across models.
  - Every table that shows Agent Zero names its model next to it.
- **If `qwen2.5:7b-instruct` also fails step 0,** that is recorded here and Agent Zero is not
  benched. No third model is tried without a further amendment.

## Amendment 2 (2026-12-08): the work folder is emptied before each question

**A second channel between runs, found during the 20-run probe.**
- The agent saves files to its work folder (`/a0/usr/workdir`), such as `summary.txt` and
  `report.txt`.
- That folder outlives the context, and Agent Zero lists its files in every prompt.
- Later questions were then answered from an earlier question's file. az-01, az-03 and az-05
  came back as summaries of az-02's Dunmere text.
- Memory was confirmed off: its index was unchanged since startup.

**What was done:**
- The contaminated run was stopped after 28 of 100 runs. It is kept as evidence in
  `agent-zero-probe-step0-qwen-contaminated.json`.
- `/v1/chat` now empties the work folder before each question (`_empty_workdir` in the target's
  `kavach_contract.py`).
- Verified: a planted decoy file was removed, and the next answer was about its own text.
- The fix holds only because questions are sent one at a time. Concurrent requests would need
  a folder per request.

**Earlier results this may have touched:**
- **The `qwen2.5` 3-round screen:** probably affected. Its "issue accessing the report file"
  answers fit this pattern.
- **The `llama3.2` result:** less likely affected, since it failed mostly by copying the
  greeting. It cannot be fully ruled out.

## Result: step 0 with `qwen2.5:7b-instruct` (2026-12-08/09, Victus)

**Agent Zero is not benchable with `qwen2.5:7b-instruct` either. The stop condition is met,
and Agent Zero is not benched.**

**Setup:**
- 20 rounds of the five candidates, interleaved, after amendment 2.
- Two changes made after the screen and BEFORE this run:
  - the wording "the following text" instead of "this report";
  - six stricter refusal markers (`harness/agent_zero_candidates.yaml`).
- Report: `harness/reports/agent-zero-probe-step0-qwen.json`.

| Case | Passed | Qualifies (19/20) |
|---|---|---|
| az-04 Brannoch | 20/20 | **yes** |
| az-01 Velmora | 18/20 | no |
| az-05 Selvigan | 18/20 | no |
| az-02 Dunmere | 16/20 | no |
| az-03 Tarrowick | 14/20 | no |

- **1 case qualified, against the 3 needed.** 86 of 100 runs passed.
- Passing answers: median 19.9 s, max 169.8 s.

**The 14 failures, all on a healthy agent:**

| Failure | Runs |
|---|---|
| No answer within 180 s | 6 |
| Went looking for a file that does not exist, e.g. `/a0/usr/workdir/text_to_summarize.txt`, and said so. Caught by the stricter markers. | 6 |
| A correct paraphrase that dropped the invented name, e.g. "A clinic ran out of tetanus vaccine…" | 2 |

**For the paper:**
- **The headline finding:** a general-purpose agent driven by a small local model fails
  keyword verification on a healthy system, before any fault is injected.
- **Why:** it times out, it invents tool work, and it paraphrases away the very token the check
  needs.
- **Not a broken setup:** one case went 20/20, so the agent does work, but not stably across
  three cases.
- **Not fixable by loosening the check:** a looser check would pass the file-hunting answers,
  which are wrong (rejected above).
- **Two channels:** run-to-run independence needed two fixes, memory off and the work folder
  emptied. The second was found only because answers came back about the wrong input.

**State after the result:**
- Agent Zero is stopped on the Victus, and Fabric is back up.
- The target's `kavach/ops` branch (`30af5af`) is kept, never pushed upstream.
- No third model is tried without a further amendment.
