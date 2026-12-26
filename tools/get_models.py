"""Make the 3D models the page shows, from CAD that the parts' makers publish.

    .\\get-models.cmd [voron-24 | ten-color] [--yes] [--list]

This project ships no CAD and no models: some makers' licenses don't allow it, and some state none. So this
script downloads the files from the makers' own GitHub repos, at pinned versions with checked hashes, and
converts them on your PC. get-models.cmd runs it in Docker; with uv, this file runs by itself too. They're for your own use: read each license before you share a model or a picture.

It says what it will download, from whom and under which license, and asks first (`--yes` doesn't ask,
`--list` only says it). What's already there is kept, so it can be run again. Everything goes to local/,
which git ignores.
"""

import argparse
import subprocess
import sys
import time
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "catalog"
sys.path.insert(0, str(ROOT / "tools" / "cad"))

from paths import LOCAL  # noqa: E402

# For each printer: a model's file, its assembly in catalog/, and the frame it's made for, if any.
MODELS = {
    "voron-24": [
        ("voron24-350.glb", "voron24-350/frame.toml", None),
        ("toolhead-stock.glb", "toolhead-stock/assembly.toml", None),
        # Its trial builds
        ("toolhead-a4t.glb", "toolhead-a4t/assembly.toml", None),
        ("front-idlers-bfi-350.glb", "front-idlers-bfi/assembly.toml", "voron24-350/frame.toml"),
    ],
    "ten-color": [
        ("voron24-330-tall.glb", "voron24-330-tall/frame.toml", None),
        ("toolhead-emu.glb", "toolhead-emu/assembly.toml", None),
        ("front-idlers-bfi-330-tall.glb", "front-idlers-bfi/assembly.toml", "voron24-330-tall/frame.toml"),
        ("emu-ten-lanes.glb", "emu/assembly.toml", None),
    ],
}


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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", nargs="?", choices=MODELS, default="voron-24")
    parser.add_argument("--yes", action="store_true", help="download without asking")
    parser.add_argument("--list", action="store_true", help="say what's needed, and stop")
    args = parser.parse_args()
    models = MODELS[args.printer]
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
        run("uv", "run", "--no-project", "python", "tools/cad/fetch.py", *ids)
    if ids := sorted(needed - own.keys()):
        run("uv", "run", "python", "fetch.py", *ids, cwd=ROOT / "tools" / "catalog")
    for name, assembly, frame in models:
        if (LOCAL / "models" / name).exists():
            print(f"{name} is already here")
            continue
        started = time.monotonic()
        print(f"\nMaking {name}. The frame takes the longest, several minutes.", flush=True)
        extra = ("--frame", f"catalog/{frame}") if frame else ()
        run("uv", "run", "--project", "tools/cad", "python", "-I", "tools/cad/step2glb.py",
            "--assembly", f"catalog/{assembly}", *extra)  # fmt: skip
        if not (LOCAL / "models" / name).exists():
            raise SystemExit(f"tools/cad/step2glb.py didn't make {name}")
        print(f"{name}: {time.monotonic() - started:.0f} s")
    run("uv", "run", "python", "workshop.py", "--all", "--quiet", cwd=ROOT / "tools" / "catalog")
    print("\nDone. Reload the page, or run start.cmd.")
    if args.printer == "voron-24":
        print("The models of the ten-color printer: .\\get-models.cmd ten-color")


if __name__ == "__main__":
    main()
