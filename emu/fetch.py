"""Download the changer software's files, one by one, from pinned commits.

    uv run --no-project python emu/fetch.py [--record] [name ...]

`emu/software.toml` names each project, its commit and which of its files are needed. Each file
goes to `local/src/<name>-<commit>/` in the main checkout and is checked against Git's own hash of
it in `emu/software.lock.json`. `--record` writes that list from GitHub's API. Nothing here is run.
"""

import argparse
import concurrent.futures
import fnmatch
import hashlib
import json
import os
import subprocess
import sys
import tomllib
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOCK = HERE / "software.lock.json"
JOBS = 6


def main_checkout() -> Path:
    """The folder that holds `local/`, which every worktree shares."""
    if local := os.environ.get("DW_LOCAL"):
        return Path(local).parent
    git = subprocess.run(["git", "-C", str(HERE), "rev-parse", "--path-format=absolute",
                          "--git-common-dir"], capture_output=True, text=True, check=True)  # fmt: skip
    return Path(git.stdout.strip()).parent


def get(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "generic-client"})
    with urllib.request.urlopen(request, timeout=60) as reply:
        return reply.read()


def blob_hash(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def folder(name: str, project: dict) -> Path:
    return main_checkout() / "local" / "src" / f"{name}-{project['commit'][:10]}"


def record(project: dict) -> dict[str, str]:
    url = f"https://api.github.com/repos/{project['repo']}/git/trees/{project['commit']}?recursive=1"
    tree = json.loads(get(url))
    if tree.get("truncated"):
        raise SystemExit("GitHub cut the file list short")
    wanted, skip = project["files"], project.get("skip", [])
    return {
        e["path"]: e["sha"]
        for e in tree["tree"]
        if e["type"] == "blob" and e["mode"] != "120000"
        and any(fnmatch.fnmatchcase(e["path"], p) for p in wanted)
        and not any(fnmatch.fnmatchcase(e["path"], p) for p in skip)
    }  # fmt: skip


def fetch(project: dict, target: Path, path: str, sha: str) -> bool:
    out = target / path
    if not out.resolve().is_relative_to(target.resolve()):
        raise SystemExit(f"refusing path {path!r}")
    if out.exists() and blob_hash(out.read_bytes()) == sha:
        return False
    quoted = urllib.parse.quote(path)
    data = get(f"https://raw.githubusercontent.com/{project['repo']}/{project['commit']}/{quoted}")
    if blob_hash(data) != sha:
        raise SystemExit(f"{path}: not the file the lock names")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("names", nargs="*")
    parser.add_argument("--record", action="store_true")
    args = parser.parse_args()
    projects = tomllib.loads((HERE / "software.toml").read_text(encoding="utf-8"))
    lock = json.loads(LOCK.read_text(encoding="utf-8")) if LOCK.exists() else {}
    for name, project in projects.items():
        if args.names and name not in args.names:
            continue
        if args.record:
            lock[name] = {"commit": project["commit"], "files": record(project)}
            LOCK.write_text(json.dumps(lock, indent=1, sort_keys=True) + "\n", encoding="utf-8")
        if lock.get(name, {}).get("commit") != project["commit"]:
            raise SystemExit(f"{name}: the lock is for another commit; use --record")
        files, target = lock[name]["files"], folder(name, project)
        with concurrent.futures.ThreadPoolExecutor(JOBS) as pool:
            new = sum(pool.map(lambda f: fetch(project, target, *f), files.items()))
        print(f"{name}: {len(files)} files, {new} new, in {target}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
