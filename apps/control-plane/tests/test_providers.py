"""Provider selection: what is chosen, what is refused, what never leaks.

No network. Every HTTP call is faked, because what matters here is not that
an OpenAI-compatible endpoint works - it does - but that Kavach picks the
right one, records which one answered, and keeps the key out of everything
it writes down.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from dataclasses import replace
from io import BytesIO
from typing import Any
from unittest.mock import patch

import pytest

from kavach.llm import providers
from kavach.llm.client import LlmClient, LlmError, OllamaClient

SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {"answer": {"type": "string"}},
    "required": ["answer"],
    "additionalProperties": False,
}
SECRET = "sk-test-do-not-leak-123456"


def a_reply(content: str = '{"answer": "ok"}', model: str = "some-model") -> Any:
    return BytesIO(json.dumps({
        "model": model,
        "choices": [{"message": {"content": content}}],
        "usage": {"prompt_tokens": 11, "completion_tokens": 22},
    }).encode())


class FakeUrlopen:
    """Records the request it was given and returns a canned reply."""

    def __init__(self, reply: Any = None, error: Exception | None = None) -> None:
        self.reply = reply
        self.error = error
        self.request: Any = None

    def __call__(self, req: Any, timeout: float = 0) -> Any:
        self.request = req
        if self.error is not None:
            raise self.error
        body = self.reply if self.reply is not None else a_reply()

        class Ctx:
            def __enter__(self) -> Any:
                return body

            def __exit__(self, *a: Any) -> None:
                return None

        return Ctx()


@pytest.fixture
def no_settings_key(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keys come from the test, never from the developer's real .env."""
    monkeypatch.setattr(providers, "key_for", lambda spec: "")
    monkeypatch.setattr(providers, "account_for", lambda spec: "")


# --- selection -------------------------------------------------------------


def test_ollama_is_the_default_and_needs_no_key() -> None:
    """PL-02: no cloud key may be required for Kavach to run."""
    client = providers.build()
    assert isinstance(client, OllamaClient)
    assert isinstance(client, LlmClient)


def test_every_listed_provider_can_actually_be_built(
    no_settings_key: None,
) -> None:
    for name in providers.names():
        client = providers.build(name, model="explicit-model",
                                 api_key="x" if name != "ollama" else "")
        assert isinstance(client, LlmClient), name
        assert client.model, f"{name} resolved to no model"


def test_a_provider_with_no_confirmed_default_model_demands_one(
    no_settings_key: None,
) -> None:
    """A row with no default must refuse, rather than guess a model name.

    This asserted `opencodezen.default_model == ""` until 2026-10-19, when
    its model list was read from a live `GET /zen/v1/models` (85 models,
    public, no key) and the row got a real default. The fact changed for a
    checked reason; the guarantee it was protecting has not, so it is tested
    here on the mechanism instead of on one provider's data - which is what
    it should have been doing in the first place.
    """
    blank = replace(providers.PROVIDERS["opencodezen"], default_model="")
    with (
        patch.dict(providers.PROVIDERS, {"opencodezen": blank}),
        pytest.raises(LlmError, match="no default model"),
    ):
        providers.build("opencodezen", api_key="x")


def test_no_provider_ships_a_default_model_nobody_looked_up(
    no_settings_key: None,
) -> None:
    """Every default in the table is a string someone read off that
    provider's own model list, and the note says where. An invented model
    name fails at the first request with an error about the model, which
    reads like the provider is broken - see the `opencodezen` row, which was
    nearly deleted on exactly that misreading."""
    for name, spec in providers.PROVIDERS.items():
        assert spec.note, (
            f"{name} ships without a note saying where its endpoint and "
            f"default model came from")


def test_an_unknown_provider_is_refused_with_the_list(
    no_settings_key: None,
) -> None:
    with pytest.raises(LlmError, match="unknown provider"):
        providers.build("not-a-provider")


def test_the_provider_is_never_inferred_from_which_key_is_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A measurement whose model depends on the contents of a .env file
    nobody re-reads is not a measurement. Selection is explicit, always."""
    monkeypatch.setattr(providers, "key_for", lambda spec: SECRET)
    assert isinstance(providers.build(), OllamaClient)


def test_the_live_providers_leave_room_for_a_reasoning_model() -> None:
    """ADR 0034. The live model (gpt-oss-120b on Groq) used up to 1546 of a
    2048 cap, and two models in the comparison failed only at that cap. A
    reasoning model's hidden tokens come out of the same budget, so the
    providers it runs on get 4096; Gemini and Cloudflare keep their 8192."""
    caps = {name: spec.max_output_tokens for name, spec in providers.PROVIDERS.items()}
    assert caps["groq"] == 4096
    assert caps["openrouter"] == 4096
    assert caps["gemini"] == caps["cloudflare"] == 8192


def test_no_base_url_in_the_table_includes_the_endpoint_path() -> None:
    """Including `/chat/completions` in a base URL doubles the path, and the
    404 that follows reads like an auth failure. Caught here instead."""
    for name, spec in providers.PROVIDERS.items():
        assert not spec.base_url.rstrip("/").endswith("chat/completions"), name
        assert spec.base_url.startswith("https://"), name


def test_tokenrouter_is_present_but_still_refuses_to_guess_a_model(
    no_settings_key: None,
) -> None:
    """This asserted `"tokenrouter" not in PROVIDERS` until 2026-10-19.

    The reason was never "TokenRouter is unwelcome" - it was that no
    endpoint had been reached, and a row with an invented base URL fails at
    the first call with a misleading error. On 2026-10-19 `POST
    api.tokenrouter.com/v1/chat/completions` answered an OpenAI-shaped 401,
    so the endpoint is confirmed and the row is legitimate.

    The half that has NOT changed is pinned here instead: TokenRouter routes
    to upstream providers, so its catalogue is per-account and `/v1/models`
    needs the key. No model name has been read off a live list, so none is
    guessed, and the client refuses until one is given.
    """
    spec = providers.PROVIDERS["tokenrouter"]
    assert spec.base_url == "https://api.tokenrouter.com/v1"
    assert spec.default_model == "", "a model name nobody read off a live list"
    with pytest.raises(LlmError, match="no default model"):
        providers.build("tokenrouter", api_key="x")


# --- the key ---------------------------------------------------------------


def test_a_missing_key_names_the_variable_to_set(no_settings_key: None) -> None:
    client = providers.build("groq", model="m")
    with pytest.raises(LlmError, match="KAVACH_GROQ_API_KEY"):
        client.structured("s", "u", SCHEMA)


def test_a_missing_key_is_not_an_error_until_the_provider_is_used(
    no_settings_key: None,
) -> None:
    """Blank is a supported state. Building the client must not raise, or a
    console that lists providers cannot list the ones you have not paid for."""
    client = providers.build("openrouter", model="m")
    assert client.available() is False


def test_the_key_is_sent_as_a_bearer_token_and_not_in_the_url(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = FakeUrlopen()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    providers.build("groq", model="m", api_key=SECRET).structured(
        "s", "u", SCHEMA)

    assert fake.request.headers["Authorization"] == f"Bearer {SECRET}"
    assert SECRET not in fake.request.full_url


def test_a_provider_that_echoes_the_key_back_does_not_leak_it(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """THE test this module exists for. The audit log is append-only, so a
    key that reaches an error message reaches it permanently."""
    err = urllib.error.HTTPError(
        "https://api.groq.com/openai/v1/chat/completions", 401, "Unauthorized",
        {},  # type: ignore[arg-type]
        BytesIO(f'{{"error":"bad key {SECRET}"}}'.encode()),
    )
    monkeypatch.setattr(urllib.request, "urlopen",
                        FakeUrlopen(error=err))
    client = providers.build("groq", model="m", api_key=SECRET)

    with pytest.raises(LlmError) as caught:
        client.structured("s", "u", SCHEMA)
    assert SECRET not in str(caught.value)
    assert "***" in str(caught.value)
    assert "401" in str(caught.value)


# --- cloudflare: the account lives in the URL --------------------------------


def test_cloudflare_puts_the_account_in_the_url(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(providers, "account_for", lambda spec: "acct123")
    fake = FakeUrlopen()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    providers.build("cloudflare", api_key=SECRET).structured("s", "u", SCHEMA)
    assert fake.request.full_url == (
        "https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1/chat/completions")
    assert json.loads(fake.request.data)["model"] == "@cf/meta/llama-3.3-70b-instruct-fp8-fast"


def test_cloudflare_without_an_account_names_the_variable_at_first_use(
    no_settings_key: None,
) -> None:
    """Like a missing key: building must not raise, using must say what to set."""
    client = providers.build("cloudflare", api_key=SECRET)
    assert client.available() is False
    with pytest.raises(LlmError, match="KAVACH_CLOUDFLARE_ACCOUNT_ID"):
        client.structured("s", "u", SCHEMA)


def test_availability_reads_cloudflare_s_own_model_list(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Its OpenAI-style `/models` answers 405, which would read as 'down'."""
    monkeypatch.setattr(providers, "account_for", lambda spec: "acct123")
    fake = FakeUrlopen(reply=BytesIO(b'{"result": []}'))
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    assert providers.build("cloudflare", api_key=SECRET).available() is True
    assert fake.request.full_url == (
        "https://api.cloudflare.com/client/v4/accounts/acct123"
        "/ai/models/search?per_page=1")


def test_every_other_provider_still_lists_models_at_base_url_models(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = FakeUrlopen(reply=BytesIO(b'{"data": []}'))
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    assert providers.build("groq", model="m", api_key=SECRET).available() is True
    assert fake.request.full_url == "https://api.groq.com/openai/v1/models"


# --- the request we actually send ------------------------------------------


def test_structured_output_is_requested_strictly(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The cloud equivalent of Ollama's grammar constraint. Without `strict`
    the schema is a suggestion, and `rca/schema.py` records what an
    unconstrained decoder costs this project."""
    fake = FakeUrlopen()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    providers.build("openrouter", model="m", api_key=SECRET).structured(
        "s", "u", SCHEMA)

    sent = json.loads(fake.request.data)
    assert sent["response_format"]["type"] == "json_schema"
    assert sent["response_format"]["json_schema"]["strict"] is True
    assert sent["response_format"]["json_schema"]["schema"] == SCHEMA
    assert sent["temperature"] == 0.0


def test_the_endpoint_is_the_base_url_plus_chat_completions(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = FakeUrlopen()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    providers.build("gemini", model="m", api_key=SECRET).structured(
        "s", "u", SCHEMA)
    assert fake.request.full_url == (
        "https://generativelanguage.googleapis.com/v1beta/openai"
        "/chat/completions"
    )


# --- provenance ------------------------------------------------------------


def test_the_response_records_which_provider_answered(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Every figure in this project is "model X scored Y". Provenance travels
    with the response so a caller cannot forget to record it."""
    monkeypatch.setattr(urllib.request, "urlopen",
                        FakeUrlopen(a_reply(model="llama-3.3-70b-versatile")))
    reply = providers.build("groq", api_key=SECRET).structured(
        "s", "u", SCHEMA)

    assert reply.provider == "groq"
    assert reply.model == "llama-3.3-70b-versatile"
    assert reply.prompt_tokens == 11
    assert reply.completion_tokens == 22
    assert reply.parsed() == {"answer": "ok"}


def test_an_ollama_response_says_ollama() -> None:
    from kavach.llm.client import LlmResponse

    assert LlmResponse(raw="{}", model="llama3.2", latency_s=0.1).provider == (
        "ollama"
    )


# --- failure modes ---------------------------------------------------------


def test_a_null_content_is_an_error_not_an_empty_diagnosis(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A refusal or a length cut-off arrives as `content: null`. Letting that
    become an empty string would hand the validator something that parses."""
    body = BytesIO(json.dumps(
        {"model": "m", "choices": [{"message": {"content": None}}]}).encode())
    monkeypatch.setattr(urllib.request, "urlopen", FakeUrlopen(body))

    with pytest.raises(LlmError, match="no content"):
        providers.build("groq", model="m", api_key=SECRET).structured(
            "s", "u", SCHEMA)


def test_an_unexpected_shape_is_an_error_not_a_crash(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    body = BytesIO(json.dumps({"something": "else"}).encode())
    monkeypatch.setattr(urllib.request, "urlopen", FakeUrlopen(body))

    with pytest.raises(LlmError, match="unexpected"):
        providers.build("groq", model="m", api_key=SECRET).structured(
            "s", "u", SCHEMA)


def test_a_proxied_base_url_is_refused_for_cloud_providers_too(
    no_settings_key: None,
) -> None:
    """PRD §6.3: Kavach's own model must never go through the fault-injection
    proxy, or injecting F01 would blind the diagnostician. A cloud URL cannot
    normally be proxied, but the check is free and the rule has no exception."""
    with pytest.raises(LlmError, match="fault-injection proxy"):
        providers.build("groq", model="m",
                        base_url="http://toxiproxy:21434/v1", api_key="k")


# --- several keys for one provider -----------------------------------------


KEY_A = "sk-key-a-111111"
KEY_B = "sk-key-b-222222"


def _http(code: int, body: str = "{}") -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        "https://x/chat/completions", code, "err", {},  # type: ignore[arg-type]
        BytesIO(body.encode()))


class SequencedUrlopen:
    """A scripted reply per call, so rotation order is observable."""

    def __init__(self, *outcomes: Any) -> None:
        self.outcomes = list(outcomes)
        self.bearers: list[str] = []

    def __call__(self, req: Any, timeout: float = 0) -> Any:
        self.bearers.append(
            req.get_header("Authorization", "").removeprefix("Bearer "))
        out = self.outcomes.pop(0)
        if isinstance(out, Exception):
            raise out

        class Ctx:
            def __enter__(self) -> Any:
                return out

            def __exit__(self, *a: Any) -> None:
                return None

        return Ctx()


def test_one_variable_holds_several_comma_separated_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(providers, "key_for",
                        lambda spec: f"  {KEY_A} , {KEY_B} ,, ")
    assert providers.keys_for(providers.PROVIDERS["groq"]) == [KEY_A, KEY_B]


def test_a_rationed_key_rotates_to_the_next_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A 429 at rep 7 of 10 otherwise throws away the whole run."""
    monkeypatch.setattr(providers, "key_for", lambda spec: f"{KEY_A},{KEY_B}")
    fake = SequencedUrlopen(_http(429, "rate limit"), a_reply())
    monkeypatch.setattr(urllib.request, "urlopen", fake)

    client = providers.build("groq")
    reply = client.structured("s", "u", SCHEMA)

    assert reply.provider == "groq"
    assert fake.bearers == [KEY_A, KEY_B], "did not try the second key"


def test_the_working_key_is_the_one_tried_first_next_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Otherwise every later call re-walks the dead key and pays its latency."""
    monkeypatch.setattr(providers, "key_for", lambda spec: f"{KEY_A},{KEY_B}")
    fake = SequencedUrlopen(_http(401, "bad key"), a_reply(), a_reply())
    monkeypatch.setattr(urllib.request, "urlopen", fake)

    client = providers.build("groq")
    client.structured("s", "u", SCHEMA)
    client.structured("s", "u", SCHEMA)

    assert fake.bearers == [KEY_A, KEY_B, KEY_B]


def test_a_provider_outage_does_not_burn_every_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """500 is the provider having a bad day, not a key problem. Cycling
    every key through the same outage turns one failure into N and empties
    the rotation for the next call, which actually needs it."""
    monkeypatch.setattr(providers, "key_for", lambda spec: f"{KEY_A},{KEY_B}")
    fake = SequencedUrlopen(_http(500, "upstream exploded"))
    monkeypatch.setattr(urllib.request, "urlopen", fake)

    client = providers.build("groq")
    with pytest.raises(LlmError, match="HTTP 500"):
        client.structured("s", "u", SCHEMA)
    assert fake.bearers == [KEY_A], "a 500 should not have advanced the key"


def test_when_every_key_is_exhausted_it_says_so_without_naming_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(providers, "key_for", lambda spec: f"{KEY_A},{KEY_B}")
    fake = SequencedUrlopen(_http(429, f"quota for {KEY_A}"),
                            _http(429, f"quota for {KEY_B}"))
    monkeypatch.setattr(urllib.request, "urlopen", fake)

    client = providers.build("groq")
    with pytest.raises(LlmError) as caught:
        client.structured("s", "u", SCHEMA)

    message = str(caught.value)
    assert "all 2 keys tried" in message
    assert KEY_A not in message and KEY_B not in message, "a key leaked"


# --- the three lists that must agree ----------------------------------------
#
# ADDED 2026-11-03. A provider is described in three places that no single
# piece of code reads together:
#
#   1. `PROVIDERS` in llm/providers.py          - the table itself
#   2. `Settings.<name>_api_key` in config.py   - how a key reaches it from .env
#   3. `CLOUD_KEYS` in harness/offline_rehearsal.sh - what the offline proof blanks
#
# All three currently agree, at seven providers. Nothing enforced it.
#
# (2) is reached by `key_for` as `getattr(get_settings(), f"{spec.name}_api_key",
# "")`, a name built at runtime with a default - so a provider whose field is
# missing or misspelled does not raise. Its key simply stops being readable
# from `.env`, which is the only gitignored place a user is told to put one,
# and the provider reports itself unavailable for no visible reason.
#
# (3) matters more. `offline_rehearsal.sh` blanks the names in `CLOUD_KEYS`
# and the report claims every cloud key was proven empty inside the container.
# A provider added to the table without a line there would stay reachable
# while the rehearsal still printed "7/7 empty" and passed. The script does
# check itself against the table, correctly - but only during `make offline`,
# which is slow and run rarely. These run in `make check`, every time.


def test_every_provider_has_a_settings_field_for_its_key() -> None:
    from kavach.config import Settings

    fields = set(Settings.model_fields)
    missing = sorted(
        f"{spec.name}_api_key"
        for spec in providers.PROVIDERS.values()
        if f"{spec.name}_api_key" not in fields
    )
    assert not missing, (
        f"these providers have no Settings field, so `key_for` will read ''"
        f" for them and a key in .env will be silently ignored: {missing}")


def test_no_settings_key_field_is_left_behind_by_a_removed_provider() -> None:
    """The other direction: a field for a provider that no longer exists is a
    knob in `.env.example` that does nothing."""
    from kavach.config import Settings

    names = {spec.name for spec in providers.PROVIDERS.values()}
    orphans = sorted(
        f for f in Settings.model_fields
        if f.endswith("_api_key") and f[: -len("_api_key")] not in names
    )
    assert not orphans, f"Settings declares keys for no known provider: {orphans}"


def test_the_offline_rehearsal_blanks_every_provider_in_the_table() -> None:
    """The safety-relevant one. A provider missing from `CLOUD_KEYS` stays
    reachable through an offline rehearsal that reports total coverage."""
    import re
    from pathlib import Path

    root = Path(__file__).resolve().parents[3]
    script = (root / "harness" / "offline_rehearsal.sh").read_text(
        encoding="utf-8")
    block = re.search(r"CLOUD_KEYS=\((.*?)\)", script, re.S)
    assert block, "CLOUD_KEYS array not found in offline_rehearsal.sh"
    listed = set(block.group(1).split())
    table = {spec.key_env for spec in providers.PROVIDERS.values()}

    assert not (table - listed), (
        f"offline_rehearsal.sh does not blank {sorted(table - listed)}, so an "
        f"offline rehearsal would leave that provider reachable while still "
        f"reporting every cloud key empty. Add it to CLOUD_KEYS.")
    assert not (listed - table), (
        f"offline_rehearsal.sh blanks {sorted(listed - table)}, which no "
        f"provider uses. Harmless, but it inflates the 'n/n empty' count the "
        f"report quotes.")


# --- routing a router ------------------------------------------------------


def test_openrouter_pins_its_upstream_when_a_run_asks_for_one(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`openai/gpt-oss-120b` is served by ~26 upstreams quantized from
    int4 to bf16. Two arms of an ablation landing on different ones differ
    by hardware, not by the variable under test."""
    monkeypatch.setenv("KAVACH_OPENROUTER_PIN", "groq")
    fake = FakeUrlopen()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    providers.build("openrouter", model="m", api_key=SECRET).structured(
        "s", "u", SCHEMA)

    sent = json.loads(fake.request.data)
    assert sent["provider"] == {"order": ["groq"],
                                "allow_fallbacks": False}


def test_without_the_pin_openrouter_routes_as_it_likes(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The pin is opt-in. Unset, the payload is exactly what it was."""
    monkeypatch.delenv("KAVACH_OPENROUTER_PIN", raising=False)
    fake = FakeUrlopen()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    providers.build("openrouter", model="m", api_key=SECRET).structured(
        "s", "u", SCHEMA)

    assert "provider" not in json.loads(fake.request.data)


def test_the_pin_reaches_no_provider_but_the_router(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Groq has no upstreams to choose between, and a stray `provider`
    key in its payload is at best ignored and at worst a 400. The pin is
    OpenRouter's alone."""
    monkeypatch.setenv("KAVACH_OPENROUTER_PIN", "groq")
    fake = FakeUrlopen()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    providers.build("groq", model="m", api_key=SECRET).structured(
        "s", "u", SCHEMA)

    assert "provider" not in json.loads(fake.request.data)


def test_a_routed_reply_records_the_machine_that_answered(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """What makes the pin a measurement rather than an assertion. If it is
    ever ignored or misspelled, the artifact says which host really served
    the call instead of recording the intention."""
    body = json.dumps({
        "model": "openai/gpt-oss-120b",
        "provider": "Groq",
        "choices": [{"message": {"content": '{"answer": "ok"}'}}],
        "usage": {"prompt_tokens": 11, "completion_tokens": 22},
    }).encode()
    monkeypatch.setattr(urllib.request, "urlopen",
                        FakeUrlopen(BytesIO(body)))
    reply = providers.build("openrouter", model="m",
                            api_key=SECRET).structured("s", "u", SCHEMA)

    assert reply.provider == "openrouter>Groq"


def test_an_unrouted_reply_keeps_the_plain_provider_name(
    no_settings_key: None, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A body with no upstream field must not grow a `>` out of nowhere."""
    monkeypatch.setattr(urllib.request, "urlopen", FakeUrlopen())
    reply = providers.build("openrouter", model="m",
                            api_key=SECRET).structured("s", "u", SCHEMA)

    assert reply.provider == "openrouter"


class _Fake:
    """A model client that answers as `name`, or raises if `fails`."""

    def __init__(self, name: str, fails: bool = False) -> None:
        self.model, self.fails, self.calls = name, fails, 0

    def available(self) -> bool:
        return not self.fails

    def structured(self, system: str, user: str, schema: dict[str, Any],
                   temperature: float = 0.0) -> Any:
        from kavach.llm.client import LlmResponse
        self.calls += 1
        if self.fails:
            raise LlmError(f"{self.model}: 429 rate limited")
        return LlmResponse(raw='{"fault_class": "F06"}', model=self.model,
                           latency_s=0.1, provider=self.model)


def test_the_backup_answers_only_when_the_primary_fails() -> None:
    ok, backup = _Fake("groq"), _Fake("gemini")
    r = providers.BackupClient(ok, backup).structured("s", "u", {})
    assert r.provider == "groq" and backup.calls == 0

    down = _Fake("groq", fails=True)
    r = providers.BackupClient(down, backup).structured("s", "u", {})
    assert r.provider == "gemini"  # provenance names who actually answered


def test_a_wrong_but_well_formed_answer_never_reaches_the_backup() -> None:
    """Asking a second model because the first disagreed is not a fallback."""
    wrong, backup = _Fake("groq"), _Fake("gemini")
    r = providers.BackupClient(wrong, backup).structured("s", "u", {})
    assert r.parsed() == {"fault_class": "F06"} and backup.calls == 0


def test_both_failing_raises_and_names_both() -> None:
    client = providers.BackupClient(_Fake("groq", True), _Fake("gemini", True))
    with pytest.raises(LlmError, match=r"primary failed.*groq.*backup failed.*gemini"):
        client.structured("s", "u", {})


def test_no_backup_declared_means_the_plain_client() -> None:
    c = providers.build_with_backup("ollama", "qwen2.5:7b-instruct")
    assert isinstance(c, OllamaClient)
    b = providers.build_with_backup("ollama", "qwen2.5:7b-instruct",
                                    backup_provider="ollama",
                                    backup_model="llama3.2")
    assert isinstance(b, providers.BackupClient) and isinstance(b, LlmClient)
