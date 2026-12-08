"""Parsing and validation for `kavach.yaml`, the onboarding contract.

Validation is strict and total: a manifest either describes a project Kavach
can operate or it is rejected with every problem listed at once. Partial
acceptance is what lets a project reach `ARMED` with an unevaluable SLO or an
ownership key that matches nothing.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Mode = Literal["SIMULATION", "APPROVAL", "AUTONOMOUS"]
Comparator = Literal["<", "<=", ">", ">=", "=="]


class GitContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    base_branch: str
    ops_branch: str = "kavach/ops"
    push: bool = False
    protected_branches: list[str] = Field(default_factory=lambda: ["main"])

    @field_validator("push")
    @classmethod
    def push_must_be_false(cls, v: bool) -> bool:
        # Not a toggle. There is no push code path, and a manifest claiming
        # otherwise is a manifest describing a system this is not.
        if v:
            raise ValueError("push must be false; Kavach never pushes to a remote")
        return v

    @field_validator("ops_branch")
    @classmethod
    def ops_branch_is_namespaced(cls, v: str) -> str:
        if not v.startswith("kavach/"):
            raise ValueError("ops_branch must be under the kavach/ namespace")
        return v


class ProjectContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    compose_file: str
    compose_project: str
    git: GitContract

    @field_validator("compose_project")
    @classmethod
    def ownership_key_present(cls, v: str) -> str:
        if not v.strip():
            raise ValueError(
                "compose_project is the Docker ownership key and cannot be blank"
            )
        return v.strip()


class ServiceContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: str
    container_name: str | None = None
    health: str | None = None
    host_port: int | None = None
    metrics: str | None = None
    profile: str | None = None
    enabled: bool = True


class SloContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    expression: str
    comparator: Comparator
    threshold: float
    window_s: int
    note: str | None = None

    @field_validator("expression")
    @classmethod
    def not_a_bare_metric_name(cls, v: str) -> str:
        """Reject the mistake the previous draft of the spec made.

        A bare metric name with a comparator is not an SLO Kavach can evaluate,
        and `quantile="0.95"` on a histogram silently matches nothing.
        """
        expr = v.strip()
        if not expr:
            raise ValueError("expression is empty")
        if 'quantile="' in expr and "histogram_quantile" not in expr:
            raise ValueError(
                "a `quantile` label on a histogram matches nothing; "
                "use histogram_quantile() over the _bucket series"
            )
        if "status=~" in expr and "5.." in expr:
            raise ValueError(
                'status is bucketed as 2xx/4xx/5xx, not numeric; '
                'status=~"5.." matches nothing - use status="5xx"'
            )
        return expr


class FastVerification(BaseModel):
    model_config = ConfigDict(extra="forbid")

    set: str
    max_duration_s: int = 120
    execution: Literal["serial"] = "serial"

    @field_validator("max_duration_s")
    @classmethod
    def must_fit_the_loop(cls, v: int) -> int:
        # The full detect-to-resolved budget is 180s. A verification probe
        # that can consume all of it cannot be used inside the loop.
        if not (10 <= v <= 150):
            raise ValueError("max_duration_s must be between 10 and 150")
        return v


class FullVerification(BaseModel):
    model_config = ConfigDict(extra="forbid")

    runner: str
    schedule_s: int = 0
    requires_cloud_key: bool = False


class VerificationContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    fast: FastVerification
    full: FullVerification | None = None


class ControlInterface(BaseModel):
    model_config = ConfigDict(extra="forbid")

    config: str
    auth: str
    auth_env: str
    settable: list[str] = Field(default_factory=list)

    @field_validator("settable")
    @classmethod
    def embed_model_never_settable(cls, v: list[str]) -> list[str]:
        """The single most dangerous setting in this target.

        `db.py` infers the embedding dimension from the model name and runs
        DROP TABLE document_chunks CASCADE when it changes, so a settable
        embed_model is a settable corpus deletion.
        """
        if "embed_model" in v:
            raise ValueError(
                "embed_model must never be settable: changing it makes the "
                "target drop its own document_chunks table"
            )
        return v


class LlmPaths(BaseModel):
    model_config = ConfigDict(extra="forbid")

    primary: str
    backup: str | None = None


class LlmContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: str
    model: str
    embedding_model: str
    paths: LlmPaths
    control_plane_path: str
    shared_with_control_plane: bool = False

    @field_validator("control_plane_path")
    @classmethod
    def not_behind_a_proxy(cls, v: str) -> str:
        if "toxiproxy" in v.lower():
            raise ValueError(
                "control_plane_path must not route through the fault-injection "
                "proxy; breaking the target would blind the diagnostician"
            )
        return v


class CorpusFingerprint(BaseModel):
    model_config = ConfigDict(extra="forbid")

    chunks: int
    files: list[str]


class BaselineContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    captures: list[str] = Field(default_factory=list)
    corpus_fingerprint: CorpusFingerprint | None = None


class EvidenceContract(BaseModel):
    """What the RCA evidence frame shows for this target (ADR 0038).

    Absent from a manifest, the frame is simple-rag's, byte for byte, which is
    what every stored result was measured on. A target that is not a RAG
    application declares its own: which metrics it has and what healthy looks
    like, which settings it exposes, and what its fast-set cases expect.
    Shown simple-rag's expectations, Fabric's frame contradicted itself (a
    30-chunk corpus reading 0, a database that does not exist), and the model
    answered INSUFFICIENT_EVIDENCE, honestly (2026-12-08).
    """

    model_config = ConfigDict(extra="forbid")

    application_service: str     # a key of `services`
    application_note: str
    # False: no retrieval, so no grounding signals, no rerank baseline, and the
    # RCA prompt without them (`diagnose_no_retrieval.txt`).
    retrieval: bool = True
    metrics: dict[str, str]      # name in evidence.METRIC_QUERIES -> healthy
    config_keys: list[str]
    fast_case_expected: str
    fast_case_note: str = ""
    health_expected: str
    log_container: str

    @field_validator("metrics", "config_keys")
    @classmethod
    def not_empty(cls, v: Any) -> Any:
        if not v:
            raise ValueError("an evidence frame with no metrics or no config "
                             "lines gives the model nothing to compare")
        return v

    @field_validator("config_keys")
    @classmethod
    def at_most_six(cls, v: list[str]) -> list[str]:
        # EV-C07 and EV-C08 are fixed ids the RCA prompt names.
        if len(v) > 6:
            raise ValueError("config_keys: at most 6 (EV-C01..EV-C06)")
        return v


DENY_ALWAYS = {"embed_model_change", "data_delete", "database_drop",
               "scale_to_zero", "migration"}


class Manifest(BaseModel):
    """A validated `kavach.yaml`."""

    model_config = ConfigDict(extra="forbid")

    # Mixed case is the actual YAML key in kavach.yaml, not a style choice.
    apiVersion: Literal["kavach/v1"]  # noqa: N815
    project: ProjectContract
    services: dict[str, ServiceContract]
    llm: LlmContract | None = None
    slo: list[SloContract]
    verification: VerificationContract
    versioned_paths: dict[str, str] = Field(default_factory=dict)
    control_interface: ControlInterface | None = None
    allowed_actions: list[str] = Field(default_factory=list)
    denied_mutations: list[str] = Field(default_factory=list)
    mode: Mode = "SIMULATION"
    confidence_threshold: float = 0.75
    baseline: BaselineContract | None = None
    # ADR 0035 4(c): the fault classes that apply to this target. Absent means
    # every registered class, which is how simple-rag has always run, so its
    # manifest need not change. A class not listed is never claimed on this
    # target and its injector refuses.
    faults: list[str] | None = None
    # ADR 0035 4(e): which files under `versioned_paths.prompts` are prompts,
    # as a relative glob. The default is simple-rag's flat `*.txt`. Fabric keeps
    # a pattern as `<name>/system.md`. Validated here, so every reader (baseline
    # capture, rollback_prompt) gets a pattern that cannot leave the directory.
    prompt_files: str = "*.txt"
    # ADR 0038: the RCA evidence frame for this target. Absent = simple-rag's.
    evidence: EvidenceContract | None = None

    @model_validator(mode="after")
    def evidence_names_a_declared_service(self) -> Manifest:
        if self.evidence and self.evidence.application_service not in self.services:
            raise ValueError(
                f"evidence.application_service {self.evidence.application_service!r} "
                f"is not a declared service: {sorted(self.services)}")
        return self

    @field_validator("prompt_files")
    @classmethod
    def prompt_files_stay_inside(cls, v: str) -> str:
        parts = v.split("/")
        if (not v or "\\" in v or v.startswith("/") or ":" in v or "**" in v
                or any(p in ("", ".", "..") for p in parts)):
            raise ValueError(f"prompt_files must be a relative glob inside the "
                             f"prompts directory, without '..' or '**': {v!r}")
        last = parts[-1]
        suffix = last.rsplit(".", 1)[-1] if "." in last else ""
        if not suffix or any(c in suffix for c in "*?[]"):
            raise ValueError(f"prompt_files must end in a fixed file "
                             f"extension such as .txt or .md: {v!r}")
        return v

    @field_validator("faults")
    @classmethod
    def faults_are_class_codes(cls, v: list[str] | None) -> list[str] | None:
        if v is None:
            return v
        if not v:
            raise ValueError("faults: an empty list would make every fault "
                             "unclaimable; omit the key to mean all classes")
        bad = [f for f in v if not re.fullmatch(r"F\d\d", f)]
        if bad:
            raise ValueError(f"faults: not fault class codes like 'F01': {bad}")
        if len(set(v)) != len(v):
            raise ValueError("faults: a class is listed twice")
        return v

    @field_validator("slo")
    @classmethod
    def at_least_one_slo(cls, v: list[SloContract]) -> list[SloContract]:
        if not v:
            raise ValueError("at least one SLO is required before enabling")
        names = [s.name for s in v]
        dupes = {n for n in names if names.count(n) > 1}
        if dupes:
            raise ValueError(f"duplicate SLO names: {sorted(dupes)}")
        return v

    @field_validator("denied_mutations")
    @classmethod
    def deny_list_is_complete(cls, v: list[str]) -> list[str]:
        missing = DENY_ALWAYS - set(v)
        if missing:
            raise ValueError(
                f"denied_mutations must include {sorted(missing)}; these are "
                "refused unconditionally and the manifest must say so"
            )
        return v

    @field_validator("allowed_actions")
    @classmethod
    def no_denied_action_allowed(cls, v: list[str]) -> list[str]:
        overlap = set(v) & DENY_ALWAYS
        if overlap:
            raise ValueError(f"allowed_actions contains denied mutations: {sorted(overlap)}")
        return v


def load(path: str | Path) -> Manifest:
    """Read and validate a manifest. Raises on any problem."""
    p = Path(path)
    raw = yaml.safe_load(p.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"{p} does not contain a YAML mapping")
    return Manifest.model_validate(raw)
