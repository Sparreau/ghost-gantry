"""Keep private history out of the public repo.

Run by `.githooks/pre-push` with the remote's name and address. It only looks at pushes to PUBLIC: this
project also rolls into private copies, which keep their own history and push it to their own place. Joining
the two there ties their commits together, and one push of that to the wrong remote would publish it all.

Refused:
- anything that has a first commit other than FIRST in its history, or that isn't a commit;
- a new commit or tag whose author, committer or tagger has an address other than GitHub's noreply ones.
"""

import re
import subprocess
import sys

PUBLIC = re.compile(r"github\.com(:\d+)?[:/]+sparreau/ghost-gantry(\.git)?/*$", re.IGNORECASE)
FIRST = "482af605779f97b503df9f7fbf7a86225b3995ac"
# The second is GitHub's own, for what's merged or changed on its site.
NOREPLY = re.compile(r"[^@\s]+@users\.noreply\.github\.com|noreply@github\.com", re.IGNORECASE)


def git(*args: str) -> str:
    return subprocess.run(["git", *args], capture_output=True, encoding="utf-8", errors="replace", check=True).stdout


def problems(remote: str, ref: str, sha: str) -> list[str]:
    """Why this can't go there. Never the address itself: it's private."""
    kind = git("cat-file", "-t", sha).strip()
    found = []
    if kind == "tag":
        tagger = re.search(r"(?m)^tagger .*<(.*)>", git("cat-file", "tag", sha))
        if tagger and not NOREPLY.fullmatch(tagger[1]):
            found.append(f"{ref}: the tag has a private email address")
    try:
        commit = git("rev-parse", "--verify", "--quiet", f"{sha}^{{commit}}").strip()
    except subprocess.CalledProcessError:
        return [*found, f"{ref}: it isn't a commit"]
    if others := set(git("rev-list", "--max-parents=0", commit).split()) - {FIRST}:
        found.append(f"{ref}: it has history that isn't Ghost Gantry's: first commit {', '.join(s[:10] for s in sorted(others))}")
    # What the remote had when we last heard from it isn't new
    for line in git("log", "--format=%h %ae %ce", commit, "--not", f"--remotes={remote}").splitlines():
        short, *emails = line.split(" ")
        if not all(NOREPLY.fullmatch(email) for email in emails):
            found.append(f"{ref}: commit {short} has a private email address")
    return found


def main() -> int:
    remote, address = sys.argv[1:3]
    if not PUBLIC.search(address):
        return 0
    found = []
    for line in sys.stdin.read().splitlines():
        ref, sha, _, _ = line.split()
        if sha.strip("0"):  # all zeros: it deletes a branch there
            found += problems(remote, ref, sha)
    if not found:
        return 0
    print("Push stopped: this would put private history in the public repo.", file=sys.stderr)
    for problem in found[:20]:
        print(f"  {problem}", file=sys.stderr)
    if len(found) > 20:
        print(f"  and {len(found) - 20} more", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
