"""Checks that a printer never starts with a simulator older than the code it runs from.

    uv run --no-project --with pytest pytest tests/test_simulator_build.py

Needs no Docker: a fake one writes down what it's told.
"""

import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "host"))
import sim  # noqa: E402
from printer import Printer  # noqa: E402

BUILT = 1_700_000_000
SOURCES = ("core/simd/src/main.rs", "core/sim-machine/src/lib.rs")


@pytest.fixture
def did(monkeypatch):
    """What was asked for, in order. Docker says every simulator was built at BUILT."""
    did = []

    def docker(*args: str, env=None, timeout=None) -> bytes:
        if args[0] == "compose":
            did.append(next(a for a in args if a in ("build", "down", "up")))
            did.append(env["DW_SIMD_TARGET"])
        elif args[0] == "volume" and args[2] == "gg-target-unbuilt":
            raise sim.SimError("no such volume")
        elif args[0] == "run":
            did.append(f"look in {next(a for a in args if ':/target' in a)}")
            listed = " ".join(f"/w/{s}" for s in SOURCES)
            return f"{BUILT}\n/target/release/simd: {listed}\n".encode()
        return b""

    monkeypatch.setattr(sim, "docker", docker)
    monkeypatch.setattr(sim, "run_script", lambda script, *a: did.append(f"{script} {' '.join(a)}"))
    monkeypatch.delenv("DW_SIMD_TREE", raising=False)
    monkeypatch.delenv("DW_SIMD_TARGET", raising=False)
    return did


@pytest.fixture
def tree(monkeypatch, tmp_path):
    """Another worktree, whose code is older than its build."""
    tree = tmp_path / "machine"
    for file in SOURCES:
        (tree / file).parent.mkdir(parents=True)
        (tree / file).touch()
        os.utime(tree / file, (BUILT - 60, BUILT - 60))
    monkeypatch.setenv("DW_SIMD_TREE", str(tree))
    return tree


def up(board: str = "simd") -> None:
    sim.Stack(Printer.load("voron-24")).up(Path("."), board)


def test_this_folders_simulator_is_built_first(did):
    up()
    own = f"gg-target-{ROOT.name}"
    assert did == [f"{ROOT / 'tools' / 'rust.sh'} cargo build --release -p simd",
                   "build", own, "down", own, "up", own]  # fmt: skip


def test_a_failed_build_leaves_the_running_printer_alone(did, monkeypatch):
    def fail(*args):
        raise sim.SimError("rust.sh failed")

    monkeypatch.setattr(sim, "run_script", fail)
    with pytest.raises(sim.SimError, match="rust.sh failed"):
        up()
    assert did == []


def test_the_stand_in_board_needs_no_simulator(did):
    up("tiny")
    assert "down" in did and not any("cargo" in d for d in did)


def test_another_worktrees_build_is_used_and_never_built(did, tree):
    up()
    own = "gg-target-machine"
    assert did == [f"look in {own}:/target:ro", "build", own, "down", own, "up", own]


@pytest.mark.parametrize("change", ["edited", "deleted"])
def test_another_worktrees_old_build_is_refused(did, tree, change):
    file = tree / SOURCES[1]
    file.touch() if change == "edited" else file.unlink()
    with pytest.raises(sim.SimError) as e:
        up()
    text = str(e.value)
    assert SOURCES[1] in text and SOURCES[0] not in text and "\n" not in text
    assert text.endswith(f"bash {tree.as_posix()}/tools/rust.sh cargo build --release -p simd")
    assert did == ["look in gg-target-machine:/target:ro"]


def test_a_worktree_without_a_build_is_refused(did, tree, monkeypatch):
    monkeypatch.setenv("DW_SIMD_TARGET", "gg-target-unbuilt")
    with pytest.raises(sim.SimError, match="hasn't been built, so build it there with: bash"):
        up()
    assert did == []
