"""ADR 0035 4(e): a target may declare which files are its prompts.

simple-rag keeps the default `*.txt`, and for it nothing changes: the same
bare-filename check, the same capture, the same repair values. Fabric keeps a
pattern as `<name>/system.md`. Every name a declared glob lets through must
still land inside the prompts directory. No network, no Docker, no model.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest
from pydantic import ValidationError

from kavach.executor.config_rollback import ActionError
from kavach.executor.prompt_rollback import DEFAULT_PATTERN, resolve
from kavach.onboarding.baseline import _capture_prompts
from kavach.onboarding.manifest import Manifest

FABRIC = "summarize/system.md"


def _digest(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:12]


def test_the_default_is_the_old_flat_txt_rule(tmp_path: Path) -> None:
    assert DEFAULT_PATTERN == "*.txt"
    assert resolve(tmp_path, "answer.txt") == (tmp_path / "answer.txt").resolve()
    for bad in ("sub/answer.txt", "summarize/system.md", "x.md"):
        with pytest.raises(ActionError):
            resolve(tmp_path, bad)


def test_a_declared_glob_accepts_its_own_files(tmp_path: Path) -> None:
    got = resolve(tmp_path, "summarize/system.md", "*/system.md")
    assert got == (tmp_path / "summarize" / "system.md").resolve()
    assert resolve(tmp_path, FABRIC, FABRIC) == got


@pytest.mark.parametrize("name", [
    "../summarize/system.md", "summarize/../../x/system.md", "/etc/system.md",
    "summarize\\system.md", "summarize/system.txt", "a/b/system.md",
    "system.md", "summarize/./system.md", "", "..",
])
def test_a_declared_glob_refuses_everything_else(tmp_path: Path, name: str) -> None:
    with pytest.raises(ActionError):
        resolve(tmp_path, name, "*/system.md")


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
def test_a_symlink_out_of_the_directory_is_refused(tmp_path: Path) -> None:
    root, outside = tmp_path / "patterns", tmp_path / "elsewhere"
    root.mkdir()
    outside.mkdir()
    (root / "evil").symlink_to(outside, target_is_directory=True)
    with pytest.raises(ActionError):
        resolve(root, "evil/system.md", "*/system.md")


@pytest.mark.parametrize("bad", [
    "", "../*.txt", "/abs/*.txt", "**/*.md", "a/../*.md", "*\\*.md",
    "C:/x/*.md", "*", "*.*", "prompts/", "./*.txt",
])
def test_the_manifest_refuses_a_glob_that_could_leave_the_directory(bad: str) -> None:
    with pytest.raises(ValidationError):
        Manifest.model_validate({**_minimal(), "prompt_files": bad})


def test_capture_names_files_by_their_path_under_the_directory(tmp_path: Path) -> None:
    d = tmp_path / "patterns"
    (d / "summarize").mkdir(parents=True)
    (d / "other").mkdir()
    body = b"You summarize."
    (d / "summarize" / "system.md").write_bytes(body)
    (d / "other" / "system.md").write_bytes(b"not served")
    contents, problems = _capture_prompts(tmp_path, "patterns", {FABRIC: _digest(body)}, FABRIC)
    assert contents == {FABRIC: "You summarize."}
    assert problems == []


def test_capture_with_the_default_is_unchanged(tmp_path: Path) -> None:
    d = tmp_path / "prompts"
    d.mkdir()
    (d / "answer.txt").write_bytes(b"A")
    (d / "notes.md").write_bytes(b"ignored")
    contents, problems = _capture_prompts(tmp_path, "prompts", {"answer.txt": _digest(b"A")})
    assert contents == {"answer.txt": "A"} and problems == []


def _minimal() -> dict[str, object]:
    return {
        "apiVersion": "kavach/v1",
        "project": {"name": "t", "compose_file": "c.yml", "compose_project": "t",
                    "git": {"base_branch": "main"}},
        "services": {"api": {"role": "application"}},
        "slo": [{"name": "s", "expression": "up", "comparator": "<",
                 "threshold": 1.0, "window_s": 60}],
        "verification": {"fast": {"set": "x.yaml"}},
    }


def test_the_minimal_manifest_is_valid_with_the_default() -> None:
    assert Manifest.model_validate(_minimal()).prompt_files == "*.txt"
