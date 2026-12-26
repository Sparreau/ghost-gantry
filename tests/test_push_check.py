"""What may go to the public repo, tried on repos made here. No network.

    uv run --no-project --with pytest pytest tests/test_push_check.py
"""

import io
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / ".githooks"))

import check_push  # noqa: E402

PUBLIC = "https://github.com/Sparreau/ghost-gantry.git"
GOOD, PRIVATE = "1+someone@users.noreply.github.com", "someone@example.com"


class Repo:
    def __init__(self, folder: Path):
        self.folder = folder
        self.git("init", "-q", "-b", "main")

    def git(self, *args: str, author: str = GOOD, committer: str = GOOD) -> str:
        who = {"GIT_AUTHOR_NAME": "Someone", "GIT_AUTHOR_EMAIL": author, "GIT_COMMITTER_NAME": "Someone",
               "GIT_COMMITTER_EMAIL": committer, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}  # fmt: skip
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")} | who
        return subprocess.run(["git", *args], cwd=self.folder, env=env, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, text: str, **who: str) -> str:
        self.git("commit", "-q", "--allow-empty", "-m", text, **who)
        return self.git("rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path, monkeypatch) -> Repo:
    made = Repo(tmp_path)
    monkeypatch.setattr(check_push, "FIRST", made.commit("first"))
    monkeypatch.chdir(tmp_path)
    for name in [k for k in os.environ if k.startswith("GIT_")]:  # set while a hook runs the tests
        monkeypatch.delenv(name)
    return made


def push(monkeypatch, *shas: str, to: str = PUBLIC) -> int:
    lines = "".join(f"refs/heads/main {sha} refs/heads/main {'0' * 40}\n" for sha in shas)
    monkeypatch.setattr(sys, "argv", ["check_push.py", "origin", to])
    monkeypatch.setattr(sys, "stdin", io.StringIO(lines))
    return check_push.main()


def test_the_projects_own_commits_may_go(repo, monkeypatch):
    assert push(monkeypatch, repo.commit("second")) == 0
    assert push(monkeypatch, repo.commit("merged on GitHub", committer="noreply@github.com")) == 0
    assert push(monkeypatch, "0" * 40) == 0, "deleting a branch"


def test_joined_history_may_not(repo, monkeypatch, capsys):
    repo.git("checkout", "-q", "--orphan", "private")
    other = repo.commit("private")
    assert push(monkeypatch, other) == 1
    repo.git("checkout", "-q", "main")
    repo.git("merge", "-q", "--allow-unrelated-histories", "-m", "joined", "private")
    joined = repo.git("rev-parse", "HEAD")
    assert push(monkeypatch, joined) == 1
    assert other[:10] in capsys.readouterr().err
    for address in ("git@github.com:Sparreau/ghost-gantry.git", "ssh://git@github.com:22/sparreau/ghost-gantry", PUBLIC + "/"):
        assert push(monkeypatch, joined, to=address) == 1, address
    for address in ("https://git.example.com/someone/workshop.git", "https://github.com/someone/ghost-gantry.git"):
        assert push(monkeypatch, joined, to=address) == 0, f"{address} isn't the public repo"


@pytest.mark.parametrize("who", ["author", "committer"])
def test_a_private_address_may_not(repo, monkeypatch, capsys, who):
    bad = repo.commit("second", **{who: PRIVATE})
    last = repo.commit("third")
    assert push(monkeypatch, last) == 1
    said = capsys.readouterr().err
    assert bad[:7] in said and PRIVATE not in said
    # Someone else's commit that's there already isn't stopped again
    repo.git("update-ref", "refs/remotes/origin/main", bad)
    assert push(monkeypatch, last) == 0


def test_a_tag_counts_too(repo, monkeypatch, capsys):
    repo.git("tag", "-a", "v1", "-m", "one")
    assert push(monkeypatch, repo.git("rev-parse", "v1")) == 0
    repo.git("tag", "-a", "v2", "-m", "two", committer=PRIVATE)
    assert push(monkeypatch, repo.git("rev-parse", "v2")) == 1
    assert "the tag" in capsys.readouterr().err


def test_the_first_commit_is_this_projects():
    run = subprocess.run(["git", "rev-list", "--max-parents=0", "HEAD"], cwd=ROOT, capture_output=True, text=True)
    if run.returncode:
        pytest.skip("not a git checkout")
    assert check_push.FIRST in run.stdout.split()
