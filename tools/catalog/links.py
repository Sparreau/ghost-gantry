"""Fetch every link in the catalog at its pinned commit and show the line it names."""

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from functools import cache

AGENT = {"User-Agent": "generic-client"}


@cache
def fetch(url: str) -> bytes:
    with urllib.request.urlopen(urllib.request.Request(url, headers=AGENT), timeout=60) as r:
        return r.read()


@cache
def tree(repo: str, commit: str) -> frozenset[str]:
    """Every file and folder in the repo at that commit."""
    data = json.loads(fetch(f"https://api.github.com/repos/{repo}/git/trees/{commit}?recursive=1"))
    if data.get("truncated"):
        raise ValueError(f"{repo}'s file list is cut short")
    return frozenset(item["path"] for item in data["tree"])


def check(cat) -> int:
    from catalog import claims

    used: dict[str, list[str]] = {}
    named = [*cat.parts.items(), *((f"mount {k}", v) for k, v in cat.mounts.items())]
    for name, body in named:
        for where, c in claims(body):
            if c.get("link"):
                used.setdefault(c["link"], []).append(f"{name} {where}".strip())
    bad = 0
    for link in sorted(used):
        if link.startswith("https://"):
            print(f"web   {link}")
            continue
        source, _, rest = link.partition(":")
        where, _, line = rest.partition("#L")
        s = cat.sources[source]
        problem, text = "", ""
        if where not in tree(s["repo"], s["commit"]):
            problem = "no such file"
        elif line:
            raw = f"https://raw.githubusercontent.com/{s['repo']}/{s['commit']}/{urllib.parse.quote(where)}"
            lines = fetch(raw).decode("utf-8", "replace").splitlines()
            n = int(re.match(r"\d+", line)[0])
            text = lines[n - 1].strip() if n <= len(lines) else ""
            problem = "" if text else "empty or missing line"
        bad += bool(problem)
        print(f"{'BAD ' if problem else 'ok  '}  {link}  {problem}{text[:150]}\n        {'; '.join(used[link][:3])}")
    print(f"{len(used)} links, {bad} bad")
    return int(bad > 0)
