"""Block secrets, large files and blocked file types from commits.

Run by `.githooks/pre-commit` on what's staged. `--all` checks every tracked file instead,
to tune the rules. It reports file and line, never the value it found.

Blocked:
- files with a suffix in BLOCKED_SUFFIXES, and any staged file over MAX_BYTES that isn't
  in SIZE_OK;
- secrets files (.env, private keys, *-secrets.json and the like);
- added lines that match a known key format.

A line holding a deliberately fake key for a test can end with `allow-secret`.
Set the three lists below for the project.
"""

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(
    subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True,
                   check=True).stdout.strip()
)  # fmt: skip

# Per project: file types that must never be committed. CAD and the 3D
# models made from it have licenses of their own.
BLOCKED_SUFFIXES = {".gcode", ".bgcode", ".gco", ".g", ".log", ".glb", ".mkv", ".img", ".step", ".stp", ".stl", ".3mf"}
# Per project: tracked files allowed over MAX_BYTES (lock files, generated specs).
SIZE_OK: set[str] = {
    f"web/public/room/{name}"
    for name in ("room.glb", *(f"{kind}-{lamp}.hdr" for kind in ("near", "set") for lamp in ("bar", "lamp", "window")))
} | {"docs/images/vase.webp"}
# Per project: files whose job is to hold fake keys (a scrubber's own tests).
SECRET_OK: set[str] = set()

MAX_BYTES = 512 * 1024
SECRET_NAMES = {
    ".env", "secrets.json", "id_rsa", "id_ed25519", "moonraker.secrets", "wpa_supplicant.conf",
}  # fmt: skip
SECRET_SUFFIXES = {".pem", ".key", ".p12", ".pfx"}
ALLOW = "allow-secret"

PATTERNS = [
    ("private-key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("anthropic", re.compile(r"sk-ant-[A-Za-z0-9_\-]{20,}")),
    ("openai", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_\-]{20,}")),
    ("github", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})")),
    ("aws", re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b")),
    ("google", re.compile(r"\bAIza[0-9A-Za-z_\-]{35}\b")),
    ("slack", re.compile(r"\bxox[abposr]-[A-Za-z0-9\-]{10,}")),
    ("stripe", re.compile(r"\b[rs]k_live_[A-Za-z0-9]{20,}")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}")),
    ("bearer", re.compile(r"(?i)\bbearer [A-Za-z0-9._~+/\-]{20,}=*")),
]
# NAME=value lines where the name says key, token, secret or password.
ENV = re.compile(
    r"\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD)[A-Z0-9_]*)([=:] ?)"
    r"[\"']?([^\s\"'`]{6,})"
)
# This project: Klipper, Moonraker and slicer files name their secrets in lower case
# (`api_key: ...`, `"printhost_apikey": "..."`).
CONFIG_SUFFIXES = {".cfg", ".conf", ".ini", ".json", ".yaml", ".yml"}
CONFIG_SECRET = re.compile(
    r"(?i)[\"']?\b\w*(?:api_?key|password|passwd|token|secret|psk)\w*[\"']?\s*[:=]\s*"
    r"[\"']?([^\s\"',]{6,})"
)
# A value that's clearly a placeholder or code (`set[str]`, `get_key()`), not a secret.
PLACEHOLDER = (
    "<", "$", "{", "%", "[", "(", "...", "example", "xxx", "changeme", "redacted", "your",
)  # fmt: skip


def git(*args: str) -> bytes:
    return subprocess.run(
        ["git", "-c", "core.quotepath=off", *args], cwd=ROOT, capture_output=True, check=True
    ).stdout


def staged_sizes(paths: list[str]) -> dict[str, int]:
    """Each path's size as staged (or as tracked, with --all), in one git call."""
    wanted, blobs = set(paths), {}
    for entry in git("ls-files", "-s", "-z").decode().split("\0"):
        meta, _, path = entry.partition("\t")
        if path in wanted:
            blobs[path] = meta.split()[1]
    if not blobs:
        return {}
    out = subprocess.run(
        ["git", "cat-file", "--batch-check=%(objectname) %(objectsize)"], cwd=ROOT,
        input="\n".join(blobs.values()) + "\n", capture_output=True, text=True, check=True,
    ).stdout  # fmt: skip
    by_blob = dict(line.split() for line in out.splitlines() if len(line.split()) == 2)
    return {path: int(by_blob.get(blob, 0)) for path, blob in blobs.items()}


def file_problems(path: str, size: int) -> list[str]:
    name = Path(path).name.lower()
    suffix = Path(path).suffix.lower()
    if suffix in BLOCKED_SUFFIXES and path not in SIZE_OK:
        return [f"{path}: a {suffix} file; this project never commits those"]
    if name in SECRET_NAMES or name.endswith("-secrets.json"):
        return [f"{path}: a secrets file"]
    if name.startswith(".env.") and name != ".env.example":
        return [f"{path}: a secrets file"]
    if suffix in SECRET_SUFFIXES or name.startswith(("id_rsa", "id_ed25519")):
        return [f"{path}: looks like a private key or certificate file"]
    if size > MAX_BYTES and path not in SIZE_OK:
        return [f"{path}: {size // 1024} KB (limit {MAX_BYTES // 1024} KB)"]
    return []


def added_lines(staged: bool):
    """(path, line number, text) for every added line, or every line with --all."""
    if not staged:
        for path in git("ls-files", "-z").decode().split("\0"):
            full = ROOT / path
            if path and path not in SECRET_OK and full.is_file():
                data = full.read_bytes()
                if b"\0" not in data[:8000]:
                    for n, line in enumerate(data.decode("utf-8", "replace").splitlines(), 1):
                        yield path, n, line
        return
    diff = git("diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=ACMR")
    path, n = None, 0
    for line in diff.decode("utf-8", "replace").split("\n"):
        if line.startswith("+++ "):
            path = line[6:] if line.startswith("+++ b/") else None
        elif line.startswith("@@"):
            n = int(line.split("+", 1)[1].split(",")[0].split(" ")[0])
        elif line.startswith("+") and path and path not in SECRET_OK:
            yield path, n, line[1:]
            n += 1


def line_problems(path: str, text: str) -> list[str]:
    if ALLOW in text:
        return []
    found = [kind for kind, pattern in PATTERNS if pattern.search(text)]
    for match in ENV.finditer(text):
        if not any(mark in match.group(3).lower() for mark in PLACEHOLDER):
            found.append("env")
            break
    if "env" not in found and Path(path).suffix.lower() in CONFIG_SUFFIXES:
        for match in CONFIG_SECRET.finditer(text):
            if not any(mark in match.group(1).lower() for mark in PLACEHOLDER):
                found.append("config")
                break
    return found


def main() -> int:
    staged = "--all" not in sys.argv
    if staged:
        names = git("diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR")
    else:
        names = git("ls-files", "-z")
    paths = [path for path in names.decode().split("\0") if path]
    sizes = staged_sizes(paths)
    problems = [problem for path in paths for problem in file_problems(path, sizes.get(path, 0))]
    for path, n, text in added_lines(staged):
        for kind in line_problems(path, text):
            problems.append(f"{path}:{n}: looks like a secret ({kind})")

    if not problems:
        return 0
    print("Commit blocked (no secrets, large files or blocked file types in git):", file=sys.stderr)
    for problem in problems:
        print(f"  {problem}", file=sys.stderr)
    print(
        "\nUnstage the file (git restore --staged <file>) or take the value out. A fake key\n"
        f"in a test can end its line with `{ALLOW}`. If a real key was staged, rotate it.",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
