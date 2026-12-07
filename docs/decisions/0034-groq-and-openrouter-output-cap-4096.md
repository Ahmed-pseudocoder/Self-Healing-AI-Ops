# ADR 0034 — Groq and OpenRouter get a 4,096-token output cap

**Date:** 2026-12-07
**Status:** Accepted by the owner 2026-12-07 ("Raise it to 4,096").
**Tests:** `tests/test_providers.py::test_the_live_providers_leave_room_for_a_reasoning_model`.
**Related:** `docs/EXPERIMENT_MODEL_COMPARISON.md` (Result 3).

## Context

Each provider row in `kavach/llm/providers.py` sets `max_output_tokens`.
- Gemini and Cloudflare were set to 8,192.
- Every other provider used the 2,048 default, Groq and OpenRouter included.

The live model is `openai/gpt-oss-120b` on Groq. It is a reasoning model, and its hidden reasoning
tokens come out of the same budget as the answer.

The model comparison (2026-11-20/21) measured what that costs:
- **The live model's margin is small:** its longest diagnosis used **1,546** of the 2,048 tokens.
- **Nemotron (OpenRouter) failed at the cap:** both of its unanswered frames stopped at **exactly
  2,048** completion tokens, with the JSON cut off.
- **gpt-oss-20b (Groq) recovered with more room:** its 8 failures (HTTP 400 "Failed to validate
  JSON") all came back right when re-asked at 8,192. Seven of the ten recovered answers used more
  than 2,048 tokens.

A cut-off diagnosis is not dangerous. It fails schema validation, so the run escalates and nothing is
written. But it is a lost heal, and with the live model it was 500 tokens away.

## Decision

Groq and OpenRouter get `max_output_tokens=4096`, set explicitly on their rows. The 2,048 default
and the other providers are unchanged.

## Why 4,096, and not 8,192

- **Enough room:** 4,096 covers every completion measured in the comparison's recovered answers,
  with room above the live model's 1,546.
- **Less credit reserved:** `providers.py` records that OpenRouter reserves credit against
  `max_tokens` before the call. A paid route with little credit refused with HTTP 402 when the
  request asked for far more than it could afford. A smaller cap reserves less.
- **The paper's numbers are unchanged:** they were all measured at the old caps, and this ADR dates
  the change.

## Consequences

- **More room, not more use:** calls to Groq and OpenRouter may return up to twice as many tokens. A
  model that does not need them does not use them.
- **Results from today on use the new cap:** they come from a different configuration than those
  before 2026-12-07. Any comparison across that date names the cap.
- **Deploying it needs an `api` image rebuild,** because the code is baked into the image.
