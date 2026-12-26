"""Make the simulator's working copy of a printer's config.

    uv run --no-project python host/prepare.py voron-24

Reads `printers/<name>/config/`, or the folder that DW_CONFIGS names if there's none (README.md), writes Moonraker settings made for the simulator, and prints every
difference from the original. If there's a `printers/<name>/overrides.cfg`, that goes above the
SAVE_CONFIG block: use one to try a real printer's config here without changing it.

The result goes to `local/run/<name>/`, replacing the last one:

    real/                the config as it is there
    config/              the working copy: the .cfg files, moonraker.conf, Mainsail's theme
    serial-links         serial ports the config names, and where the simulated board is
    mainsail-db.jsonl    the name and colors Mainsail shows
    run.json             the printer, its config's hash and the time
    addons/              modules to put in Klipper's and Moonraker's folders, if any

A printer with a `[design]` table in its `host.toml` has its config made by the script named there.
"""

import argparse
import configparser
import datetime
import difflib
import hashlib
import importlib
import json
import os
import re
import shutil
import sys
from pathlib import Path

from printer import Printer, config_folder, folder, names, setting

ROOT = Path(__file__).resolve().parent.parent
HOST = ROOT / "host"

AUTOSAVE = b"#*# <---------------------- SAVE_CONFIG ---------------------->"
START = "# ----- Simulator overrides start: printers/{name}/overrides.cfg -----"
END = "# ----- Simulator overrides end -----"


class PrepareError(Exception):
    pass


def parse(text: str) -> configparser.RawConfigParser:
    """Read a config the way Klipper does (klippy/configfile.py)."""
    config = configparser.RawConfigParser(
        strict=False, inline_comment_prefixes=(";", "#"), delimiters=(":", "=")
    )
    config.read_string("\n".join(re.sub(r"#.*", "", line) for line in text.splitlines()))
    return config


def options(config: configparser.RawConfigParser) -> set[tuple[str, str]]:
    return {(s.lower(), o.lower()) for s in config.sections() for o in config.options(s)}


def add_overrides(real: bytes, overrides: str, name: str) -> bytes:
    """Put the overrides above the SAVE_CONFIG block, where Klipper lets them win."""
    regular, mark, saved = real.partition(AUTOSAVE)
    saved_text = "\n".join(
        line.removeprefix("#*#").removeprefix(" ")
        for line in (mark + saved).decode("utf-8").splitlines()[2:]
    )
    # Klipper reads the SAVE_CONFIG block last, so an override of a value in it does nothing.
    lost = options(parse(overrides)) & options(parse(saved_text))
    if lost:
        raise PrepareError(f"SAVE_CONFIG already sets these, so the override is ignored: {lost}")
    newline = "\r\n" if b"\r\n" in real else "\n"
    block = [START.format(name=name), *overrides.strip().splitlines(), END, ""]
    lead = b"" if not regular or regular.endswith(b"\n") else newline.encode()
    return regular + lead + (newline.join(block) + newline).encode() + mark + saved


def serial_links(texts: list[str]) -> dict[str, str]:
    """Each serial port the config names, and the link the simulated board makes for it."""
    links = {}
    for text in texts:
        config = parse(text)
        for section in config.sections():
            if section == "mcu" or section.startswith("mcu "):
                path = config.get(section, "serial", fallback=None)
                if path and not path.startswith("/run/dw/"):
                    links[path] = "/run/dw/" + section.replace(" ", "-")
    return links


def read_tree(folder: Path) -> dict[str, bytes]:
    return {p.relative_to(folder).as_posix(): p.read_bytes()
            for p in sorted(folder.rglob("*")) if p.is_file()}  # fmt: skip


def diff(old: dict[str, bytes], new: dict[str, bytes], a: str, b: str) -> str:
    out = []
    for path in sorted(old.keys() | new.keys()):
        before, after = (
            tree.get(path, b"").decode("utf-8", "replace").splitlines() for tree in (old, new)
        )
        names = f"{a}/{path}" if path in old else "(none)", f"{b}/{path}" if path in new else "(none)"
        out += difflib.unified_diff(before, after, *names, lineterm="", n=2)
        if old.get(path) != new.get(path) and before == after:
            out.append(f"{path}: only line endings or the last line's end differ")
    return "\n".join(out)


def config_hash(files: dict[str, bytes]) -> str:
    """One hash for a whole config, the same whatever the line endings."""
    whole = hashlib.sha256()
    for path, data in sorted(files.items()):
        whole.update(path.encode() + b"\0" + data.replace(b"\r\n", b"\n") + b"\0")
    return whole.hexdigest()


def read_config(name: str) -> dict[str, bytes]:
    """A printer's own .cfg files. Anything else in the folder configures other programs."""
    files = read_tree(config_folder(name))
    if "printer.cfg" not in files:
        where = setting("DW_CONFIGS")
        also = f"{where} has no {name}/config/printer.cfg either" if where else "DW_CONFIGS isn't set either: see README.md"
        raise PrepareError(f"no printers/{name}/config/printer.cfg, and {also}")
    return {p: data for p, data in files.items() if p.endswith(".cfg")}


def prepare(name: str, out: Path | None = None, trusted: str | None = None) -> dict:
    """`trusted`: whose requests Moonraker accepts, besides the container's own. An address or a
    network; without it, the gateway of the printer's own Docker network, which is this PC."""
    out = out or ROOT / "local" / "run" / name
    if (printer := Printer.load(name)).design:
        return prepare_design(printer, out, trusted)
    real = read_config(name)
    config = dict(real)
    if (overrides := folder(name) / "overrides.cfg").exists():
        config["printer.cfg"] = add_overrides(
            real["printer.cfg"], overrides.read_text(encoding="utf-8"), name
        )
    run = write(out, printer, real, config, trusted=trusted)
    run |= {"printer": name, "config_sha256": config_hash(real)}
    (out / "run.json").write_text(json.dumps(run, indent=2) + "\n", encoding="utf-8")
    return run


def prepare_design(printer: Printer, out: Path, trusted: str | None = None) -> dict:
    """DW_LANES picks another number of filament lanes than host.toml's."""
    script = ROOT / printer.design["make"]
    sys.path.insert(0, str(script.parent))
    lanes = int(os.environ.get("DW_LANES") or printer.design["lanes"])
    made = importlib.import_module(script.stem).make(printer.name, lanes)
    config = read_tree(made / "config")
    extra = (ROOT / printer.design["moonraker"]).read_text(encoding="utf-8")
    run = write(out, printer, config, config, moonraker_extra=extra, trusted=trusted)
    for part in ("klipper", "moonraker"):
        for path, data in read_tree(made / part).items():
            target = out / "addons" / part / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    build = ROOT / printer.design["build"]
    text = importlib.import_module(build.stem).make(printer.name, made / "config")
    (out / "build.toml").write_text(text, encoding="utf-8", newline="\n")
    run |= {"printer": printer.name, "config_sha256": config_hash(config), "lanes": lanes}
    (out / "run.json").write_text(json.dumps(run, indent=2) + "\n", encoding="utf-8")
    return run


def theme(printer: Printer) -> bytes:
    colors = printer.theme
    css = (HOST / "theme" / "custom.css").read_text(encoding="utf-8")
    return (f":root {{ --sim-color: {colors['color']}; --sim-background: {colors['background']}; "
            f"--sim-stripes: {colors['stripes_deg']}deg; }}\n\n{css}").encode()  # fmt: skip


def write(out: Path, printer: Printer, real: dict[str, bytes], config: dict[str, bytes],
          sim_name: str | None = None, moonraker_extra: str = "",
          trusted: str | None = None) -> dict:  # fmt: skip
    """Write a run folder. The tests also use it, for a tiny config with a name of its own."""
    sim_name = sim_name or printer.sim_name
    moonraker = (HOST / "moonraker.conf").read_text(encoding="utf-8") + moonraker_extra
    links = serial_links([d.decode("utf-8") for p, d in config.items() if p.endswith(".cfg")])
    config = config | {
        "moonraker.conf": moonraker.replace("@TRUSTED@", trusted or printer.address("gateway")).encode(),
        ".theme/custom.css": theme(printer),
    }
    if out.exists():
        shutil.rmtree(out)
    for folder, files in (("real", real), ("config", config)):
        for path, data in files.items():
            target = out / folder / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    lines = "".join(f"{path} {target}\n" for path, target in links.items())
    (out / "serial-links").write_text(lines, encoding="utf-8", newline="\n")
    settings = {
        "general": {"printername": sim_name},
        "uiSettings": {"logo": printer.theme["color"], "primary": printer.theme["color"]},
    }
    with open(out / "mainsail-db.jsonl", "w", encoding="utf-8", newline="\n") as f:
        for key, value in settings.items():
            f.write(json.dumps({"namespace": "mainsail", "key": key, "value": value}) + "\n")
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    return {"sim_name": sim_name, "prepared": now, "folder": str(out)}


def report(run: dict) -> str:
    out = Path(run["folder"])
    real, config = read_tree(out / "real"), read_tree(out / "config")
    ours = {path: config.pop(path) for path in list(config) if path not in real}
    return "\n".join([
        f"{run['sim_name']}: a design with {run['lanes']} lanes" if "lanes" in run else
        f"{run['sim_name']}: config {run['config_sha256'][:10]}",
        f"Working copy: {out}",
        "",
        "Every difference from the original config:",
        diff(real, config, "real", "simulator") or "(none)",
        "",
        f"Written for the simulator: {', '.join(ours)}",
    ])  # fmt: skip


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", choices=names())
    args = parser.parse_args()
    try:
        print(report(prepare(args.printer)))
    except (PrepareError, FileNotFoundError) as e:
        print(f"Can't prepare {args.printer}: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
