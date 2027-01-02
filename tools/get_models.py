"""Make the 3D models the page shows, from CAD that the parts' makers publish.

    .\\get-models.cmd [voron-24 | ten-color | ...] [--yes] [--list]

This project ships no CAD and no models: some makers' licenses don't allow it, and some state none. So this
script downloads the files from the makers' own GitHub repos, at pinned versions with checked hashes, and
converts them on your PC. get-models.cmd runs it in Docker; with uv, this file runs by itself too. They're for your own use: read each license before you share a model or a picture.

It says what it will download, from whom and under which license, and asks first (`--yes` doesn't ask,
`--list` only says it). What's already there is kept, so it can be run again. Everything goes to local/,
which git ignores.
"""

import argparse
import json
import struct
import subprocess
import sys
import time
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "catalog"
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "tools" / "cad")]

from paths import LOCAL  # noqa: E402
from printer import DEFAULT, Printer, names  # noqa: E402


def read(file: Path) -> dict:
    return tomllib.loads(file.read_text(encoding="utf-8"))


def sources_of(file: Path) -> set[str]:
    """The CAD an assembly needs, with that of the ones it's built on."""
    data = read(file)
    found = {use["source"] for use in data.get("use", [])} - {"made"}
    more = [entry["file"] for entry in data.get("include", [])] + [data[k] for k in ("assembly",) if k in data]
    for name in more:
        found |= sources_of((file.parent / name).resolve())
    return found


def run(*command: str, cwd: Path = ROOT) -> None:
    if subprocess.run(command, cwd=cwd).returncode:
        raise SystemExit(f"This failed: {' '.join(command)}")


def complete(path: Path) -> bool:
    try:
        with path.open("rb") as f:
            magic, version, size, n, kind = struct.unpack("<4sIII4s", f.read(20))
            if (magic, version, size, kind) != (b"glTF", 2, path.stat().st_size, b"JSON") or n > size - 20:
                return False
            doc = json.loads(f.read(n))
            return isinstance(doc, dict) and bool(doc.get("nodes"))
    except (OSError, ValueError, struct.error):
        return False


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", nargs="?", choices=names(), default=DEFAULT)
    parser.add_argument("--yes", action="store_true", help="download without asking")
    parser.add_argument("--list", action="store_true", help="say what's needed, and stop")
    args = parser.parse_args()
    models = [(m["file"], m["assembly"], m.get("frame")) for m in Printer.load(args.printer).models]
    if not models:
        raise SystemExit(f"printers/{args.printer}/host.toml names no [[models]].")
    needed = set().union(*(sources_of(CATALOG / assembly) for _, assembly, _ in models))
    own, shared = read(CATALOG / "sources.toml")["sources"], read(CATALOG / "schema" / "sources.toml")

    print(f"The models of SIM {args.printer} are made from:\n")
    for sid in sorted(needed):
        source = own.get(sid) or shared[sid]
        here = "already here" if any((LOCAL / "cad" / sid).glob("*")) else "to download"
        print(f"  {source.get('note') or source['name']}\n    https://github.com/{source['repo']}"
              f"\n    License: {source['license']}. {here.capitalize()}.")  # fmt: skip
    if args.list:
        return
    if not args.yes and input("\nDownload what's missing and make the models? [y/N] ").strip().lower() != "y":
        raise SystemExit("Nothing was downloaded.")

    if ids := sorted(needed & own.keys()):
        run(sys.executable, "tools/cad/fetch.py", *ids)
    if ids := sorted(needed - own.keys()):
        run("uv", "run", "python", "fetch.py", *ids, cwd=ROOT / "tools" / "catalog")
    for number, (name, assembly, frame) in enumerate(models, 1):
        if complete(LOCAL / "models" / name):
            print(f"{name} is already here")
            continue
        started = time.monotonic()
        print(f"\nMaking {name}, {number} of {len(models)}. Some take several minutes.", flush=True)
        extra = ("--frame", f"catalog/{frame}") if frame else ()
        run("uv", "run", "--project", "tools/cad", "python", "-I", "tools/cad/step2glb.py",
            "--assembly", f"catalog/{assembly}", *extra)  # fmt: skip
        if not complete(LOCAL / "models" / name):
            raise SystemExit(f"tools/cad/step2glb.py didn't make {name}")
        print(f"{name}: {time.monotonic() - started:.0f} s")
    run("uv", "run", "python", "workshop.py", "--all", "--quiet", cwd=ROOT / "tools" / "catalog")
    print("\nDone. Reload the page, or start Ghost Gantry.")
    for name in names():
        if any(not complete(LOCAL / "models" / m["file"]) for m in Printer.load(name).models):
            print(f"The models of SIM {name}: .\\get-models.cmd {name}"
                  f" (Linux and macOS: docker compose run --rm models {name})")


if __name__ == "__main__":
    main()
