"""Download the published CAD files listed in catalog/sources.toml.

Each file goes into its own folder, local/cad/<source id>/, of the main checkout (git ignores
`local/`). Files are pinned to a commit and checked against the recorded SHA-256; `--record`
writes the hashes of new entries into sources.toml. Zip files are unpacked beside the zip, into
`unpacked/`, refusing any member that would land outside it.

    uv run --no-project python tools/cad/fetch.py [--record] [id ...]
"""

import argparse
import hashlib
import re
import shutil
import tomllib
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from paths import CATALOG, LOCAL

ALLOWED = {
    "VoronDesign/Voron-2",
    "VoronDesign/Voron-Stealthburner",
    "VoronDesign/Voron-Tap",
    "JaredC01/Galileo2",
    "bigtreetech/BIGTREETECH-OCTOPUS-V1.0",
    "bigtreetech/EBB",
    # For SIM ten-color, as named in catalog/schema/sources.toml.
    "Armchair-Heavy-Industries/A4T",
    "DW-Tas/Crossbow-Filament-Cutter",
    "DW-Tas/EMU",
    "DW-Tas/Printed-Xol-Carriage-v2",
    "tetsu97/WristWatch-G2-Extruder",
}


def download(url: str, target: Path) -> None:
    part = target.with_suffix(target.suffix + ".part")
    with urllib.request.urlopen(url, timeout=60) as r, part.open("wb") as f:
        shutil.copyfileobj(r, f, 1 << 20)
    part.replace(target)


def unpack(archive: Path, into: Path) -> None:
    root = into.resolve()
    with zipfile.ZipFile(archive) as z:
        for m in z.infolist():
            if not (root / m.filename).resolve().is_relative_to(root):
                raise SystemExit(f"{archive.name}: refusing member {m.filename!r}")
        z.extractall(root)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--record", action="store_true", help="write missing hashes to sources.toml")
    args = ap.parse_args()
    toml = CATALOG / "sources.toml"
    text = toml.read_text(encoding="utf-8")
    for sid, s in tomllib.loads(text)["sources"].items():
        if args.ids and sid not in args.ids:
            continue
        if s["repo"] not in ALLOWED:
            raise SystemExit(f"{sid}: {s['repo']} isn't one of the approved repos")
        folder = LOCAL / "cad" / sid
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / Path(s["path"]).name
        if not target.exists():
            url = f"https://raw.githubusercontent.com/{s['repo']}/{s['commit']}/"
            download(url + urllib.parse.quote(s["path"]), target)
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        if not s.get("sha256") and args.record:
            head = re.escape(f'[sources."{sid}"]\n')
            text = re.sub(rf"({head}(?:.+\n)*?)sha256 = \"\"", rf'\g<1>sha256 = "{digest}"', text)
        elif s.get("sha256") != digest:
            raise SystemExit(f"{sid}: hash is {digest}, expected {s.get('sha256')!r}")
        if target.suffix == ".zip" and not (folder / "unpacked").exists():
            unpack(target, folder / "unpacked")
        print(f"{sid}: {target.stat().st_size / 1e6:.1f} MB ok")
    if args.record:
        toml.write_text(text, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
