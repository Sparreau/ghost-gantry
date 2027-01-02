"""What a quick look needs wherever it runs: on this PC, where quicklook.py starts containers for it,
and in the app, where inside.py runs it in a container that's always there (compose.yaml).

Python 3.9 has to be able to run this: the app's container is Debian 11, for Klipper's sake.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LONGEST_NAME = 80
RESERVED = re.compile(r"(con|prn|aux|nul|com\d|lpt\d)(\..*)?", re.IGNORECASE)
# What describes a simulated printer, in printers/<name>. web/server/quicklook.ts has the same list
MACHINE = ("host.toml", "build.toml", "machine.toml", "overrides.cfg", "changer.config", "config")


def clean_name(file_name: str, sha256: str) -> str:
    """A name for the result that's safe in a path and an address, from any G-code file's name.
    Two files whose names only differ in what was left out still get different ones."""
    stem = re.sub(r"\.(gcode|gco|g)$", "", file_name, flags=re.IGNORECASE)
    safe = re.sub(r"[^A-Za-z0-9_-]+", "_", stem)[:LONGEST_NAME].strip("_-")
    if safe and safe == stem and not RESERVED.fullmatch(safe):
        return safe
    return f"{safe or 'print'}-{sha256[:8]}"


def machine_sha256(folder: Path, config: Path | None = None) -> str:
    """One number for the whole description of a simulated printer, to tell whether it has changed.
    `config`: where its config is, if not in its own folder."""
    places = {name: folder / name for name in MACHINE} | ({"config": config} if config else {})
    found = {name: place for name, place in places.items() if place.is_file()}
    found |= {f"{name}/{f.relative_to(place).as_posix()}": f
              for name, place in places.items() for f in place.rglob("*") if f.is_file()}  # fmt: skip
    total = hashlib.sha256()
    for name, file in sorted(found.items()):
        data = file.read_bytes().replace(b"\r\n", b"\n")  # git may write either in Windows
        total.update(f"{name} {len(data)}\n".encode() + data)
    return total.hexdigest()


def result_name(folder: Path, stem: str) -> str:
    """Keep earlier previews, including a different configuration of the same G-code."""
    name, revision = stem, 1
    while (folder / f"{name}.dwql").exists():
        revision += 1
        name = f"{stem}-{revision}"
    return name


def entry_of(path: Path) -> dict:
    size = path.stat().st_size
    with path.open("rb") as f:
        if f.read(8) != b"DWQUICK1":
            raise ValueError("unknown format")
        length = struct.unpack("<I", f.read(4))[0]
        if length > size - 12 or length > 64 * 1024 * 1024:
            raise ValueError("invalid header length")
        header = json.loads(f.read(length))
    if not isinstance(header, dict) or not isinstance(header.get("beads"), dict):
        raise ValueError("invalid preview header")
    return {"name": path.stem, "file": path.name, "bytes": size,
            **{k: header.get(k) for k in ("t", "beads", "made")}}


def write_index(folder: Path, making: str | None = None, failed: dict | None = None) -> None:
    """List the results for the page, which can't look in the folder itself."""
    results = []
    for path in sorted(folder.glob("*.dwql")):
        try:
            results.append(entry_of(path))
        except (OSError, ValueError, struct.error, RecursionError) as e:
            print(f"Skipping damaged preview {path.name}: {e}", file=sys.stderr)
    index = {"results": results, "making": making, "failed": failed}
    part = folder / "index.json.tmp"
    part.write_text(json.dumps(index))
    part.replace(folder / "index.json")


def ready_config(prepared: Path, notes: str = "/tmp/notes.jsonl") -> None:
    """Add our own module for Klipper's batch mode to a prepared config. It writes to `notes`."""
    config = prepared / "config" / "printer.cfg"
    config.write_bytes(f"[dw_quicklook]\nnotes: {notes}\n".encode() + config.read_bytes())
    extras = prepared / "addons" / "klipper" / "klippy" / "extras"
    extras.mkdir(parents=True, exist_ok=True)
    shutil.copy(HERE / "dw_quicklook.py", extras)


def dictionary_args(dictionaries: dict[str, str], folder: str = "/dicts") -> list[str]:
    """The boards' dictionaries as run.sh and `simd quicklook` want them: the main board's first."""
    files = {name: f"{folder}/{d}.dict" for name, d in dictionaries.items()}
    return [files.pop("mcu"), *(f"{name}={file}" for name, file in files.items())]


def look_command(simd: list[str], about: str, dicts: list[str], build: str, result: str,
                 batch: str = "/tmp") -> list[str]:  # fmt: skip
    """`simd` reading Klipper's batch output, in the folder `batch`, while Klipper writes it."""
    look = [*simd, "quicklook", "--about", about, "--batch", batch]
    look += [arg for d in dicts for arg in ("--dict", d)]
    return [*look, build, result]
