"""Model providers. One registry, one OpenAI-compatible client, one factory.

Ollama stays the default and stays the reported configuration (`PL-02`: no
cloud key may be REQUIRED for Kavach to run). The cloud providers exist
because of one measured finding: no local 3B-7B model wrote a unified diff
that applies, 0 of 15 (ADR 0011). Diagnosis is not the bottleneck; writing a
diff is, and the obvious next variable is a bigger model.

WHY ONE CLIENT FOR FOUR PROVIDERS
Groq, OpenRouter, Gemini and OpenCode Zen all speak the OpenAI chat
completions protocol: `POST {base}/chat/completions`, a bearer token, and
`response_format` for structured output. So they differ only in a base URL,
an environment variable and a default model, which makes them a TABLE rather
than four classes. Adding a provider is one row.

Ollama is the odd one out - its own `/api/chat` with a `format` field - and
it already has a working client, so it keeps it.

EVERY RESPONSE CARRIES THE PROVIDER THAT PRODUCED IT
`LlmResponse.provider` is not decoration. Every number in this project is
"model X scored Y": RCA 10 of 10, the 0 of 15 diff finding, the MTTR
figures. The moment the provider can vary between runs, a result without its
provenance is unreproducible, and the measurements are the deliverable. So
provenance travels with the response rather than being remembered by the
caller.

NO SILENT FALLBACK BETWEEN PROVIDERS
There is deliberately no "try the cloud, fall back to Ollama" path here. It
would make the model that produced a given result non-deterministic, which
is the same defect in a different coat. A caller that wants a fallback must
ask for each provider explicitly and record which one answered.

SECRETS
A key is read from the environment, sent in a header, and never logged,
never put in an exception message, and never written to a record. The error
paths below quote status codes and response bodies; `_scrub` exists because
a provider that echoes the Authorization header into an error body would
otherwise leak it into an audit log that is append-only by design.
"""

from __future__ import annotations

import contextlib
import json
import os
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, replace
from typing import Any

from kavach.llm.client import (
    LlmClient,
    LlmError,
    LlmResponse,
    OllamaClient,
    assert_not_proxied,
)

OLLAMA = "ollama"

# Sent on every cloud request, and it is load-bearing rather than polite.
#
# Groq and OpenCode Zen sit behind Cloudflare, which answers the default
# `Python-urllib/3.12` with HTTP 403 and `error code: 1010` - its browser
# integrity check. That reads exactly like a rejected key and sent this
# project looking at the wrong thing for a while, so the fix is recorded
# next to the cause.
#
# It names Kavach honestly. It is deliberately NOT a copied browser string:
# the problem is an unidentified client, and the fix for that is to identify
# the client, not to impersonate a different one.
USER_AGENT = (
    "Kavach/1.0 (self-healing-ai-ops; "
    "+https://github.com/NotArsal/Self-Healing-AI-Ops)"
)


@dataclass(frozen=True)
class Provider:
    """One OpenAI-compatible endpoint."""

    name: str
    base_url: str
    key_env: str
    default_model: str
    note: str = ""
    # Not every "OpenAI-compatible" layer accepts every OpenAI field.
    # Gemini's rejects `seed` outright with HTTP 400 "Unknown name seed:
    # Cannot find field", so the determinism hint is dropped for it rather
    # than dropped for everyone. Providers that honour it stay reproducible.
    supports_seed: bool = True
    # The output budget. 2048 is generous for what the schemas allow - the
    # diff is capped at 4000 characters and the rationale at 600 - but a
    # REASONING model spends hidden thinking tokens out of the same budget
    # and they do not appear in `completion_tokens`. Gemini 3.8-flash spent
    # ~3000 on this project's patch prompt and returned 33 tokens of answer
    # under a 2048 cap, sometimes cut mid-string. At 8192 it returns a whole
    # one. So the budget is per-provider rather than one number that is
    # wrong for somebody.
    max_output_tokens: int = 2048
    # For a provider whose URLs contain an account (Cloudflare): the
    # variable it comes from. `{account}` in `base_url` and `models_url` is
    # filled in when the client is built; unset, the URL keeps its
    # placeholder and the client refuses at first use, exactly as it does
    # for a missing key.
    account_env: str = ""
    # Where `available()` lists models, for a provider whose OpenAI-style
    # `/models` does not exist. Empty means `{base_url}/models`.
    models_url: str = ""


# The table. A base URL here NEVER includes `/chat/completions`: the client
# appends it, and including it doubles the path for a 404 that looks like an
# auth problem.
PROVIDERS: dict[str, Provider] = {
    "openrouter": Provider(
        name="openrouter",
        base_url="https://openrouter.ai/api/v1",
        key_env="KAVACH_OPENROUTER_API_KEY",
        default_model="anthropic/claude-sonnet-4.5",
        note="one key, most models; model string selects the vendor",
        # 4096, not the 2048 default (ADR 0034): Nemotron's two failed
        # diagnoses in the model comparison both stopped at exactly 2048.
        max_output_tokens=4096,
    ),
    "groq": Provider(
        name="groq",
        base_url="https://api.groq.com/openai/v1",
        key_env="KAVACH_GROQ_API_KEY",
        default_model="openai/gpt-oss-120b",
        note="fast inference, open-weight models only. Was "
             "llama-3.3-70b-versatile until 2026-11-09, when GET "
             "/v1/models returned 11 ids and that was not among them "
             "- a run asking for it gets HTTP 404 'does not exist or "
             "you do not have access to it'. Groq decommissions "
             "models, so a default here has a shelf life; the "
             "chat-capable ids on 2026-11-09 were openai/gpt-oss-120b, "
             "openai/gpt-oss-20b, openai/gpt-oss-safeguard-20b, "
             "qwen/qwen3.8-27b and allam-2-7b.",
        # 4096, not the 2048 default (ADR 0034): the live model's longest
        # diagnosis used 1546, and gpt-oss-20b's failures cleared at 8192.
        max_output_tokens=4096,
    ),
    "gemini": Provider(
        name="gemini",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        key_env="KAVACH_GEMINI_API_KEY",
        # 2.5-flash was retired for new users on 2026-10-18; the API
        # itself named 3.8-flash as the replacement.
        default_model="gemini-3.8-flash",
        note="Google's OpenAI-compatibility layer, not the native API",
        supports_seed=False,
        max_output_tokens=8192,
    ),
    "opencodezen": Provider(
        name="opencodezen",
        base_url="https://opencode.ai/zen/v1",
        key_env="KAVACH_OPENCODEZEN_API_KEY",
        # RE-CHECKED 2026-10-19 and KEPT. It was up for removal on the
        # suspicion it did not work; `GET /zen/v1/models` answers 200 with 85
        # models, so the row was not broken - it was incomplete. The earlier
        # expired key had stopped the list being read, and an empty
        # `default_model` then made every call fail in a way that looked like
        # a dead provider.
        default_model="deepseek-v4.1-flash-free",
        note="85 models, list is public at /zen/v1/models; the -free tier "
             "suits PL-02's no-required-cost posture",
    ),
    # --- added 2026-10-19 --------------------------------------------------
    "ollamacloud": Provider(
        name="ollamacloud",
        base_url="https://ollama.com/v1",
        key_env="KAVACH_OLLAMACLOUD_API_KEY",
        # The closest thing to the measured local configuration that is not
        # on this machine: same engine, same structured-output behaviour,
        # someone else's GPU. Distinct from the `ollama` provider, which is
        # the LOCAL server and takes no key - they share a vendor and nothing
        # else, so they are two rows.
        default_model="gemma4:31b",
        note="Ollama's hosted API; 22 cloud models, list is public at "
             "https://ollama.com/api/tags. Verified 2026-10-19: "
             "/v1/chat/completions returns an OpenAI-shaped 401 without a "
             "key, so the path reaches the auth layer",
    ),
    "tokenrouter": Provider(
        name="tokenrouter",
        base_url="https://api.tokenrouter.com/v1",
        key_env="KAVACH_TOKENROUTER_API_KEY",
        # NO DEFAULT MODEL, on purpose. TokenRouter routes to upstream
        # providers, so the catalogue is per-account and `/v1/models`
        # answers 401 without a key - there is no public list to read one
        # off. `build()` therefore refuses until a model is named, which is
        # the honest failure; guessing would fail at the first request with
        # an error about the model instead of about the guess.
        #
        # To fill this in:
        #   curl -H "Authorization: Bearer $KAVACH_TOKENROUTER_API_KEY"         #        https://api.tokenrouter.com/v1/models
        default_model="",
        note="verified 2026-10-19: POST /v1/chat/completions answers an "
             "OpenAI-shaped 401 without a key, so the path reaches the "
             "auth layer. Model list is per-account, hence no default",
    ),
    "nvidia": Provider(
        name="nvidia",
        base_url="https://integrate.api.nvidia.com/v1",
        key_env="KAVACH_NVIDIA_API_KEY",
        # 70B instruct rather than one of the nemotron-3 reasoning models.
        # A reasoning model spends hidden thinking tokens out of the same
        # output budget - see `max_output_tokens` - and Gemini already cost
        # this project an afternoon of truncated answers that way.
        default_model="nvidia/llama-3.1-nemotron-70b-instruct",
        note="NVIDIA NIM / build.nvidia.com; 81 models, list is public at "
             "/v1/models without a key. Keys look like nvapi-...",
    ),
    # --- added 2026-11-21 --------------------------------------------------
    "cloudflare": Provider(
        name="cloudflare",
        base_url="https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1",
        key_env="KAVACH_CLOUDFLARE_API_KEY",
        account_env="KAVACH_CLOUDFLARE_ACCOUNT_ID",
        # `GET /ai/v1/models` answers 405 "GET not supported for requested
        # URI", so availability is read off the native catalogue instead.
        models_url="https://api.cloudflare.com/client/v4/accounts/{account}"
                   "/ai/models/search?per_page=1",
        # A non-reasoning model, for the reason given on the nvidia row.
        default_model="@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        note="Workers AI, OpenAI-compatible; endpoint from Cloudflare's docs "
             "and verified 2026-11-21: `seed` and strict json_schema both "
             "accepted (HTTP 200). llama-3.3-70b honoured the schema; "
             "gpt-oss-20b returned JSON that ignored it, so strictness is "
             "per model here. Models retire quietly: llama-3.1-8b, "
             "llama-3.2-1b, qwen3-30b-a3b and deepseek-r1-distill-32b "
             "answered 410 on 2026-11-20 while still in the catalogue",
        # The catalogue's reasoning models (qwen3.8, gpt-oss) think inside
        # the same budget; see `max_output_tokens`.
        max_output_tokens=8192,
    ),
}

# TokenRouter was deliberately absent until 2026-10-19: asked for on
# 2026-10-18, no public API could be confirmed, and inventing a base URL
# would have produced a provider failing at the first call with a
# misleading error. Its documentation turned up, so it is a row now - see
# the entry above. The rule it was waiting on is unchanged: a row goes in
# when its endpoint has been reached, not when its name is known.


def _scrub(text: str, key: str) -> str:
    """Never let a key reach a log, a record or an exception message."""
    if key and key in text:
        text = text.replace(key, "***")
    return text


def key_for(spec: Provider) -> str:
    """The key for a provider, from settings first and the environment second.

    Settings FIRST because that is where `.env` actually lands.
    `pydantic_settings` reads `.env` into the `Settings` object, not into
    `os.environ`, so a key written to `.env` - which is exactly what a user
    is told to do, and the only gitignored place for it - is invisible to
    `os.environ.get`. Reading the environment alone would mean every key
    silently appeared absent unless it had also been exported by hand.

    The environment is still consulted, because compose and CI set variables
    that way and never write a `.env`.
    """
    field = f"{spec.name}_api_key"
    try:
        from kavach.config import get_settings

        value = str(getattr(get_settings(), field, "") or "")
        if value:
            return value
    except Exception:
        # Settings may be unconstructable in a bare context (a probe script,
        # a test). The environment is then the only source, which is fine.
        pass
    return os.environ.get(spec.key_env, "")


def account_for(spec: Provider) -> str:
    """The account a provider's URL needs, by the same rule as `key_for`:
    settings first (where `.env` lands), the environment second."""
    if not spec.account_env:
        return ""
    try:
        from kavach.config import get_settings

        value = str(getattr(get_settings(), f"{spec.name}_account_id", "") or "")
        if value:
            return value
    except Exception:
        pass
    return os.environ.get(spec.account_env, "")


def _with_account(url: str, account: str) -> str:
    return url.replace("{account}", account) if account else url


def keys_for(spec: Provider) -> list[str]:
    """Every key configured for a provider, in the order they are tried.

    One variable, comma-separated, because free tiers are rationed per key
    and a run that dies at rep 7 of 10 on a 429 has wasted the whole run.
    `KAVACH_GROQ_API_KEY=key_a,key_b,key_c` is three keys; no commas is one,
    which is every existing setup unchanged.

    THIS IS NOT THE FALLBACK THIS MODULE REFUSES
    The header rule - no silent fallback between providers - exists because
    a result whose MODEL varies between runs is unreproducible. Rotating a
    key varies who is billed and nothing else: same provider, same model,
    same seed, same answer. Provenance is untouched, so the objection does
    not apply. Falling back from Groq to Gemini would still be refused.
    """
    raw = key_for(spec)
    return [k.strip() for k in raw.split(",") if k.strip()]


# A key is retired for THIS CALL on these and nothing else. 401/403 is a key
# that is wrong or revoked and 429 is one that is out of quota; the next key
# plausibly fixes both. A 500 or a timeout is the provider having a bad day,
# and cycling every key through the same outage turns one failure into N,
# empties the rotation, and reports the last one as if it were the cause.
_ROTATE_ON = frozenset({401, 403, 429})


class OpenAiCompatClient:
    """Any provider that speaks OpenAI chat completions.

    Structured output uses `response_format: {"type": "json_schema", ...}`
    with `strict: true`, which is the closest equivalent to Ollama's
    grammar-constrained decoding. Our schemas set
    `additionalProperties: false` and list every property in `required`,
    which strict mode requires, so they pass through unchanged.

    That last sentence was ASSERTED HERE AND WRONG from 2026-10-19 to
    2026-11-09. `Diagnosis.rejected_alternatives` had a default, so
    Pydantic omitted it from `required`, and the first cloud call for a
    DIAGNOSIS died on HTTP 400. `PatchProposal` is strict-conformant by
    accident, so the P7 patch runs on Groq and Gemini worked and hid this.
    Ollama's decoder does not care, so no local run could reveal it
    either. It is now enforced by
    `test_rca.py::test_diagnosis_schema_is_openai_strict_conformant`,
    which walks the schema and needs no key, rather than restated here.

    A provider that does not support strict json_schema fails loudly here
    rather than quietly degrading to free text. Degrading would mean the
    decoder constraint silently stopped existing, and `rca/schema.py` records
    at length what unconstrained decoding costs this project.
    """

    def __init__(
        self,
        provider: Provider,
        model: str = "",
        api_key: str = "",
        timeout_s: float = 180.0,
    ) -> None:
        assert_not_proxied(provider.base_url)
        self.provider = provider
        account = account_for(provider)
        self.base_url = _with_account(provider.base_url, account).rstrip("/")
        self.models_url = (_with_account(provider.models_url, account)
                           if provider.models_url else f"{self.base_url}/models")
        self.model = model or provider.default_model
        self._keys = [api_key] if api_key else keys_for(provider)
        # Where the next call starts. A key that works keeps being used
        # rather than re-walking the dead ones on every request.
        self._at = 0
        self.timeout_s = timeout_s
        if not self.model:
            raise LlmError(
                f"provider {provider.name!r} has no default model, so a model "
                f"must be given explicitly (KAVACH_LLM_MODEL)"
            )

    @property
    def _key(self) -> str:
        """The key in play. Kept as a property so the no-key check, the
        availability probe and the scrubber all read the same thing."""
        return self._keys[self._at] if self._at < len(self._keys) else ""

    def _headers(self, key: str = "") -> dict[str, str]:
        return {
            "Authorization": f"Bearer {key or self._key}",
            "User-Agent": USER_AGENT,
        }

    def _scrub_all(self, text: str) -> str:
        """Every configured key, not just the one that happened to fail.

        A rotation means an error body can quote a key other than the
        current one, and a scrubber that only knows about `self._key` would
        pass the rest straight into an append-only audit log.
        """
        for k in self._keys:
            text = _scrub(text, k)
        return text

    # --- availability -------------------------------------------------------

    def available(self) -> bool:
        """A key is present and `/models` answers.

        Checked rather than assumed because the failure it catches - a key
        that is absent, expired or for the wrong provider - otherwise surfaces
        in the middle of a measurement run as a 401 that looks like a model
        problem.
        """
        if "{account}" in self.models_url:
            return False
        for i, key in enumerate(self._keys):
            try:
                req = urllib.request.Request(
                    self.models_url, headers=self._headers(key))
                with urllib.request.urlopen(req, timeout=15) as r:
                    json.load(r)
            except Exception:
                continue
            # Start the next real call on the key that just answered.
            self._at = i
            return True
        return False

    # --- the one call -------------------------------------------------------

    def structured(
        self,
        system: str,
        user: str,
        schema: dict[str, Any],
        temperature: float = 0.0,
    ) -> LlmResponse:
        if not self._keys:
            raise LlmError(
                f"no API key for {self.provider.name}: set "
                f"{self.provider.key_env} in .env (comma-separate several "
                f"to rotate). Kavach runs on Ollama without any cloud key "
                f"(PL-02); a cloud provider is opt-in"
            )
        if "{account}" in self.base_url:
            raise LlmError(
                f"no account ID for {self.provider.name}: set "
                f"{self.provider.account_env} in .env"
            )
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": "kavach_reply",
                    "strict": True,
                    "schema": schema,
                },
            },
            "stream": False,
            # Bounded on purpose, and not only to control cost.
            #
            # Left unset, a provider assumes its model's maximum. OpenRouter
            # reserves credits against that assumption and refused with HTTP
            # 402 - "you requested up to 64000 tokens, but can only afford
            # 97" - which reads like an empty account rather than a missing
            # parameter. The per-provider value is on the table row.
            "max_tokens": self.provider.max_output_tokens,
            # Same determinism contract as the Ollama path. `seed` is added
            # below only where the provider accepts it - see `supports_seed`.
            "temperature": temperature,
            "top_p": 1.0,
        }
        if self.provider.supports_seed:
            payload["seed"] = 42
        # ONE MODEL ID, ~26 DIFFERENT MACHINES.
        #
        # OpenRouter is a router: `openai/gpt-oss-120b` is served by 26
        # upstreams whose quantizations run from int4 to bf16. That is
        # fine for ordinary use and fatal for a comparison - two arms of
        # an ablation landing on int4 and bf16 differ by hardware, not by
        # the variable under test, and nothing in the artifact would say
        # so. A measurement run therefore names its upstream and refuses
        # fallback.
        #
        # An environment variable rather than a table row because the pin
        # is a property of A RUN, not of the provider: pinning the row
        # would send this provider's default `anthropic/claude-sonnet-4.5`
        # to an upstream that has never served it. Unset - the default -
        # nothing is added and OpenRouter routes as it likes.
        pin = os.environ.get("KAVACH_OPENROUTER_PIN", "").strip()
        if pin and self.provider.name == "openrouter":
            payload["provider"] = {"order": [pin], "allow_fallbacks": False}
        body = json.dumps(payload).encode()
        started = time.perf_counter()
        # Each key once, starting from the one that last worked. Only the
        # statuses in _ROTATE_ON advance; everything else raises here, so a
        # provider outage is still reported as a provider outage.
        order = [(self._at + n) % len(self._keys) for n in range(len(self._keys))]
        last = ""
        data = None
        for n, i in enumerate(order):
            req = urllib.request.Request(
                f"{self.base_url}/chat/completions",
                data=body,
                headers={**self._headers(self._keys[i]),
                         "Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=self.timeout_s) as r:
                    data = json.load(r)
                self._at = i
                break
            except urllib.error.HTTPError as exc:
                detail = ""
                with contextlib.suppress(Exception):
                    detail = exc.read().decode("utf-8", "replace")[:300]
                last = (f"{self.provider.name} returned HTTP {exc.code}: "
                        f"{self._scrub_all(detail)}")
                if exc.code not in _ROTATE_ON or n == len(order) - 1:
                    raise LlmError(
                        last + (f" (all {len(order)} keys tried)"
                                if len(order) > 1
                                and exc.code in _ROTATE_ON else "")
                    ) from exc
            except Exception as exc:
                raise LlmError(
                    f"{self.provider.name} call failed: "
                    f"{self._scrub_all(str(exc))}"
                ) from exc
        if data is None:  # pragma: no cover - the loop raises or breaks
            raise LlmError(last or f"{self.provider.name}: no response")
        elapsed = time.perf_counter() - started

        try:
            content = data["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError) as exc:
            raise LlmError(
                f"unexpected {self.provider.name} response shape: "
                f"{self._scrub_all(str(data)[:300])}"
            ) from exc
        if content is None:
            raise LlmError(
                f"{self.provider.name} returned no content; the model may "
                f"have refused or hit a length limit"
            )

        usage = data.get("usage") or {}
        return LlmResponse(
            raw=str(content),
            model=str(data.get("model") or self.model),
            latency_s=elapsed,
            prompt_tokens=int(usage.get("prompt_tokens") or 0),
            completion_tokens=int(usage.get("completion_tokens") or 0),
            provider=_provenance(self.provider.name, data),
        )


def _provenance(name: str, data: dict[str, Any]) -> str:
    """Who answered - the endpoint called, and the machine behind it.

    A router answers for someone else. `provider="openrouter"` names the
    front door and loses the only part that affects the number, so where
    the body says which upstream served the request, that travels too:
    `openrouter>Groq`. Every other provider is unchanged.

    This is what makes a pin a MEASUREMENT instead of an assertion. If
    `KAVACH_OPENROUTER_PIN` is ever ignored, dropped or misspelled, the
    artifact says which host really answered each call rather than
    recording the intention and hiding the fact.
    """
    upstream = data.get("provider")
    if name == "openrouter" and isinstance(upstream, str) and upstream:
        return f"{name}>{upstream}"
    return name


def names() -> list[str]:
    """Every provider that can be selected, Ollama included."""
    return [OLLAMA, *sorted(PROVIDERS)]


def build(
    provider: str = OLLAMA,
    model: str = "",
    ollama_base_url: str = "",
    api_key: str = "",
    base_url: str = "",
) -> LlmClient:
    """The one way to obtain a model client.

    `provider` is explicit. There is no auto-detection from which key happens
    to be set: that would make the model behind a measurement depend on the
    contents of a `.env` file nobody reads, and the whole point of carrying
    provenance is that it is never inferred.

    THE TWO URL PARAMETERS ARE SEPARATE ON PURPOSE
    `ollama_base_url` is where Ollama listens and is IGNORED by every cloud
    provider. `base_url` overrides a cloud provider's own endpoint and is
    ignored by Ollama.

    They were one parameter for about an hour, and every caller had an
    Ollama URL to hand (`settings.llm_base_url`, `--ollama`) and passed it
    positionally. So selecting OpenRouter sent the request to
    127.0.0.1:11434, Ollama replied `404 page not found`, and three
    different providers produced byte-identical errors that looked like a
    routing problem at their end. Two names cost nothing and make that
    unrepresentable.
    """
    key = provider.strip().lower() or OLLAMA
    if key == OLLAMA:
        return OllamaClient(
            base_url=ollama_base_url or "http://localhost:11434",
            model=model or "llama3.2",
        )
    spec = PROVIDERS.get(key)
    if spec is None:
        raise LlmError(
            f"unknown provider {provider!r}; available: {names()}"
        )
    if base_url:
        # `replace`, not a fresh Provider. Rebuilding it field by field
        # dropped `supports_seed` and `max_output_tokens` back to their
        # defaults, so `--base-url` against Gemini silently re-enabled the
        # `seed` it answers 400 to and cut its budget from 8192 to 2048.
        # Every field the table sets has a measured reason behind it; an
        # override of one of them must not quietly revert the others.
        spec = replace(spec, base_url=base_url)
    return OpenAiCompatClient(spec, model=model, api_key=api_key)


class BackupClient:
    """A primary model and ONE declared backup, tried only if the primary fails.

    This is the explicit fallback the module header allows, not the silent one
    it refuses: the backup is named in config (`KAVACH_LLM_BACKUP_*`), and the
    response that comes back still carries the provider and model that actually
    answered, so every result stays attributable.

    "Fails" means the primary raised `LlmError`: unreachable, timed out, rate
    limited, or an unusable reply. A primary that answers - however wrong - is
    never second-guessed here. Asking a second model because the first one
    disagreed with the detector would be asking until something agrees, which
    turns the diagnosis into the detector's answer with extra steps.
    """

    def __init__(self, primary: LlmClient, backup: LlmClient) -> None:
        self.primary = primary
        self.backup = backup
        self.model = primary.model

    def available(self) -> bool:
        return self.primary.available() or self.backup.available()

    def structured(self, system: str, user: str, schema: dict[str, Any],
                   temperature: float = 0.0) -> LlmResponse:
        try:
            return self.primary.structured(system, user, schema, temperature)
        except LlmError as first:
            try:
                return self.backup.structured(system, user, schema, temperature)
            except LlmError as second:
                raise LlmError(f"primary failed: {first}; "
                               f"backup failed: {second}") from second


def build_with_backup(provider: str, model: str, ollama_base_url: str = "",
                      backup_provider: str = "",
                      backup_model: str = "") -> LlmClient:
    """`build()` plus the declared backup, if one is declared. Empty = none."""
    primary = build(provider, model, ollama_base_url=ollama_base_url)
    if not backup_provider.strip():
        return primary
    return BackupClient(primary, build(backup_provider, backup_model,
                                       ollama_base_url=ollama_base_url))
