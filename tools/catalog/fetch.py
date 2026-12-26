"""Download the CAD files listed in catalog/schema/sources.toml, one by one.

    uv run python fetch.py [--record] [source ...]

Each file goes to local/cad/<source>/ in the main checkout, comes from the pinned commit, and is
checked against the SHA-256 in catalog/schema/files.lock.toml. `--record` adds hashes for new files.
A zip is unpacked beside itself, refusing members that would land outside the folder.
"""

import argparse
import hashlib
import tomllib
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from paths import CAD, SCHEMA

LOCK = SCHEMA / "files.lock.toml"


def raw_url(repo: str, commit: str, path: str) -> str:
    return f"https://raw.githubusercontent.com/{repo}/{commit}/{urllib.parse.quote(path)}"


def unpack(archive: Path) -> None:
    root = (archive.parent / archive.stem).resolve()
    with zipfile.ZipFile(archive) as z:
        for member in z.infolist():
            if not (root / member.filename).resolve().is_relative_to(root):
                raise SystemExit(f"{archive.name}: refusing member {member.filename!r}")
        z.extractall(root)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("sources", nargs="*")
    ap.add_argument("--record", action="store_true")
    args = ap.parse_args()
    sources = tomllib.loads((SCHEMA / "sources.toml").read_text(encoding="utf-8"))
    lock = tomllib.loads(LOCK.read_text(encoding="utf-8")) if LOCK.exists() else {}
    for sid, s in sources.items():
        if args.sources and sid not in args.sources:
            continue
        for path in s["files"]:
            target = CAD / sid / Path(path).name
            key = f"{sid}/{path}"
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                request = urllib.request.Request(
                    raw_url(s["repo"], s["commit"], path), headers={"User-Agent": "generic-client"}
                )
                with urllib.request.urlopen(request, timeout=120) as r:
                    data = r.read()
                part = target.with_name(target.name + ".part")
                part.write_bytes(data)
                part.replace(target)
            digest = hashlib.sha256(target.read_bytes()).hexdigest()
            if key not in lock:
                if not args.record:
                    raise SystemExit(f"{key}: no recorded hash; run with --record")
                lock[key] = digest
            if lock[key] != digest:
                raise SystemExit(f"{key}: hash differs from the recorded one")
            if target.suffix == ".zip" and not (target.parent / target.stem).exists():
                unpack(target)
            print(f"ok {target.stat().st_size // 1024:>7} KB  {key}")
    if args.record:
        lines = ["# SHA-256 of each downloaded file. Written by tools/catalog/fetch.py --record."]
        lines += [f'"{k}" = "{v}"' for k, v in sorted(lock.items())]
        LOCK.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
