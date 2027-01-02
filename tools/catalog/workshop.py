"""Check a printer's parts, or compare a trial build with the real one.

    uv run python workshop.py voron-24                  the printer as it is
    uv run python workshop.py voron-24 a4t-g2           printers/voron-24/what-if/a4t-g2.toml
    uv run python workshop.py --all                     every build, for the web page
    uv run python workshop.py --all --samples           and refresh the examples in samples/

Add --clearance to also move the toolhead over its full travel and look for contact. That takes a
minute or two for a build it hasn't seen; the answer is kept in local/catalog/clearance/.

Writes local/catalog/<printer>/<build>.json (see catalog/schema/result.schema.json) and, for a
trial build, <build>.patch: the change it proposes to printer.cfg. It never changes the printer's files.
"""

import argparse
import json
import sys
import textwrap
from pathlib import Path

import build as builds
import catalog
import clearance
import klippercfg
import paths
import rules

FORMAT = 1
SAMPLES = Path(__file__).resolve().parent / "samples"


def config_of(entry: dict) -> tuple[klippercfg.Config, str]:
    """The printer's config, and its folder in this repo."""
    name = entry["config"]["file"]
    return klippercfg.load(paths.config_file(name)), Path(name).parent.as_posix()


def result(b: builds.Build, cat: catalog.Catalog, travel: dict | None = None) -> tuple[dict, str]:
    """Everything the web page shows for a build, and its patch. `travel` is clearance.report()'s answer."""
    cfg, prefix = config_of(b.entry)
    findings = rules.review(b, cat, cfg)
    if travel:
        findings = sorted([*travel["findings"], *findings], key=lambda f: rules.LEVELS.index(f["level"]))
    changes, edits = rules.config_changes(b, cat, cfg)
    stops = [f for f in findings if f["level"] == "stop"]
    apart = [f for f in stops if f["code"] in ("no-connection", "no-host", "mount-full")]
    warns = [f for f in findings if f["level"] == "warn"]
    checks = [f for f in findings if f["level"] == "check"]
    joined = [p for p in b.pieces.values() if p.mount]
    if apart:
        text = f"Doesn't go together: {'; '.join(f['title'] for f in apart)}."
    elif stops:
        text = f"Goes together, but don't build it yet: {'; '.join(f['title'] for f in stops)}."
    elif warns:
        text = f"Goes together. {len(warns)} thing{'s' * (len(warns) > 1)} likely to cause trouble, {len(checks)} to check by hand."
    else:
        text = f"Goes together. {len(checks)} thing{'s' * (len(checks) != 1)} to check by hand."
    out = {
        "format": FORMAT,
        "build": {
            "id": b.path.stem if b.base else "real",
            "name": b.name,
            "printer": b.printer,
            "trial": b.base is not None,
            "file": (b.path.relative_to(paths.ROOT) if b.path.is_relative_to(paths.ROOT) else b.path).as_posix(),
            "config": b.entry["config"],
            "size": {"bed": b.entry["size"]["bed"], **cat.claim(b.entry["size"])},
            "travel": {k: b.entry["travel"][k] for k in "xyz"},
            "swap": b.swap,
        },
        "verdict": {
            "connects": not apart,
            "buildable": not stops,
            "text": text,
            "known": catalog.weakest(*(p.joined_by for p in joined)),
        },
        "parts": [_piece(p, b, cat) for p in b.pieces.values()],
        "removed": [],
        "findings": findings,
        "mass": rules.mass(b),
        "shopping": rules.shopping(b, cat),
        "config": changes,
        "clearance": {k: v for k, v in travel.items() if k != "findings"} if travel else None,
        "check_by_hand": list(dict.fromkeys(f["check"] for f in [*findings, *changes] if f.get("check"))),
        "changes": None,
    }
    if b.base:
        out["removed"] = [
            {"id": p.id, "part": p.part["id"], "name": p.part["name"]}
            for p in b.base.pieces.values()
            if not any(q.entry is p.entry for q in b.pieces.values())
        ]
        out["changes"] = compare(b, cat, out)
    return out, _header(b, changes) + klippercfg.patch(cfg, edits, prefix)


def _header(b: builds.Build, changes: list[dict]) -> str:
    """Text above the patch. `git apply` skips it."""
    lines = [
        f"{b.name}: a proposed change, made by tools/catalog from {b.entry['config']['file']}.",
        "Apply it only when the new parts are on the printer. Not in this patch, to do by hand:",
    ]
    for c in changes:
        if c["to"] == "?" or c["action"] in ("add", "recalibrate", "check"):
            lines.append(f"- [{c['section']}] {c['option'] or ''}: {c['why']} {c.get('step') or c.get('check') or ''}".rstrip())
    return "\n".join(lines) + "\n\n"


def _piece(p: builds.Piece, b: builds.Build, cat: catalog.Catalog) -> dict:
    new = b.base is not None and not any(q.entry is p.entry for q in b.base.pieces.values())
    return {
        "id": p.id,
        "part": p.part["id"],
        "name": p.part["name"],
        "kind": p.part["kind"],
        "made": p.part["made"],
        "on": p.on,
        "mount": p.mount,
        "mount_name": cat.mounts[p.mount]["name"] if p.mount else None,
        "at": list(p.at) if p.at else None,
        "joined": {"ok": p.on is None or p.mount is not None, "known": p.joined_by},
        "there": cat.claim(p.entry) if "known" in p.entry else None,
        "new": new,
        "stand_in": "stand_in" in p.part,
        "source": cat.source_of(p.part),
    }


def compare(b: builds.Build, cat: catalog.Catalog, out: dict) -> dict:
    """The trial build against the real one, as short lines anyone can read."""
    before, after = rules.mass(b.base), out["mass"]
    lines = []
    shop = out["shopping"]
    grams = sum((r["g"] or 0) * r["qty"] for r in shop["print"])
    lines.append(f"Print {sum(r['qty'] for r in shop['print'])} parts, about {grams:.0f} g of filament.")
    lines.append(f"Buy: {', '.join(f'{r['qty']} × {r['name']}' for r in shop['buy']) or 'nothing'}, plus screws.")
    if shop["reuse"]:
        lines.append(f"Reuse: {', '.join(dict.fromkeys(r['name'] for r in shop['reuse']))}.")
    delta = after["g"] - before["g"]
    lines.append(f"Toolhead about {abs(delta):.0f} g {'lighter' if delta < 0 else 'heavier'} ({before['g']:.0f} to {after['g']:.0f} g), of the parts whose mass is known.")
    skipped = [f"{'before' if m is before else 'after'}: {', '.join(m['without'])}" for m in (before, after) if m["without"]]
    if skipped:
        lines.append(f"Not weighed: {'; '.join(skipped)}.")
    nozzle = None
    old, new = b.base.nozzle(), b.nozzle()
    if old and new:
        move = [round(n - o, 2) for o, n in zip(old[0], new[0], strict=True)]
        known = catalog.weakest(old[1], new[1])
        nozzle = {"move": move, "known": known, "check": "Assumes the hotend's printhead puts the nozzle where Voron's does. Measure both toolheads from the Tap's lower screws to the nozzle tip."}
        words = [
            f"{abs(v):.2f} mm {pos if v > 0 else neg}"
            for v, pos, neg in zip(move, ("to the right", "further back", "higher"), ("to the left", "further forward", "lower"), strict=True)
            if abs(v) >= 0.05
        ]
        if words:
            lines.append(f"The nozzle sits {' and '.join(words)} on the carriage.")
    if out["clearance"]:
        lines += out["clearance"]["lines"]
    sets = [c for c in out["config"] if c["action"] in ("set", "add", "remove")]
    again = [c for c in out["config"] if c["action"] == "recalibrate"]
    lines.append(f"printer.cfg: {len(sets)} lines or sections change, {len(again)} values to calibrate again.")
    return {
        "lines": lines,
        "mass": {"before_g": before["g"], "after_g": after["g"], "delta_g": round(delta, 1), "known": catalog.weakest(before["known"], after["known"]),
                 "without_before": before["without"], "without_after": after["without"]},
        "nozzle": nozzle,
    }  # fmt: skip


def travel_of(b: builds.Build, make: bool) -> dict | None:
    """The clearance answer, against the real build's when both are known."""
    if b.nozzle() is None:
        return None
    say = lambda text: print(f"  checking {b.name}: {text}", file=sys.stderr, flush=True)  # noqa: E731
    mine = clearance.saved(b, make, say)
    base = clearance.saved(b.base, make, say) if b.base else None
    return clearance.report(mine, base) if mine else None


def show(r: dict) -> None:
    def say(text, pad="  "):
        print(textwrap.fill(text, 110, initial_indent=pad, subsequent_indent=pad + "  "))

    print(f"\n{r['build']['name']}")
    say(r["verdict"]["text"])
    if r["changes"]:
        for line in r["changes"]["lines"]:
            say(f"- {line}")
    else:
        say(f"- Toolhead: {r['mass']['g']:.0f} g for the parts whose mass is known. Not weighed: {', '.join(r['mass']['without']) or 'none'}.")
    for f in r["findings"]:
        say(f"{f['level'].upper()}: {f['title']}. {f['why']} [{f['known']}]")
        if f.get("fix"):
            say(f"Fix: {f['fix']}", "    ")
        if f.get("check"):
            say(f"Check: {f['check']}", "    ")
    if r["config"]:
        print("  printer.cfg:")
    for c in r["config"]:
        where = f"{c['file']}:{c['line']} " if c["line"] else ""
        change = {"set": f"{c['from'] or 'not set'} -> {c['to']}", "remove": "remove", "add": "add", "recalibrate": f"{c['from'] or ''} calibrate again", "check": f"{c['from'] or ''} check"}[c["action"]]
        say(f"{where}[{c['section']}] {c['option'] or ''}: {change}. {c['why']} [{c['known']}]", "    ")


def save(r: dict, patch: str) -> Path:
    path = paths.OUT / r["build"]["printer"] / f"{r['build']['id']}.json"
    write_json(path, r)
    if r["build"]["trial"]:
        path.with_suffix(".patch").write_text(patch, encoding="utf-8", newline="\n")
    return path


def whole_catalog(cat: catalog.Catalog) -> dict:
    """Every part and mount, so the web page can list what plugs in where without reading TOML."""

    def mounts(rows):
        return [{k: m[k] for k in ("mount", "max", "required", "shares") if k in m} | {"known": m["known"]} for m in rows]

    parts = {}
    for pid, p in cat.parts.items():
        parts[pid] = {
            "name": p["name"],
            "kind": p["kind"],
            "made": p["made"],
            "about": p.get("about", ""),
            "tags": p.get("tags", []),
            "stand_in": "stand_in" in p,
            "mass": {"g": p["mass"].get("g"), **cat.claim(p["mass"])},
            "source": cat.source_of(p),
            "mounts_to": mounts(p.get("mounts_to", [])),
            "offers": mounts(p.get("offers", [])),
        }
    return {"format": FORMAT, "parts": parts, "mounts": {k: {"name": m["name"], "about": m.get("about", "")} for k, m in cat.mounts.items()}}


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("printer", nargs="?")
    ap.add_argument("trial", nargs="?")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--clearance", action="store_true", help="work out contact over the full travel, if it isn't saved yet")
    ap.add_argument("--samples", action="store_true", help="also write samples/, which git keeps")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()
    cat = catalog.load()
    if args.all:
        files = sorted(path for name in paths.printers.names()
                       for pattern in ("parts.toml", "what-if/*.toml")
                       for path in paths.printers.folder(name).glob(pattern))
        if args.samples:
            files += sorted([paths.MODDED / "parts.toml", *paths.MODDED.glob("what-if/*.toml")])
    elif args.printer:
        folder = paths.PRINTERS / args.printer
        files = [folder / "what-if" / f"{args.trial}.toml" if args.trial else folder / "parts.toml"]
    else:
        ap.error("name a printer, or use --all")
    for file in files:
        b = builds.load(file, cat)
        r, patch = result(b, cat, travel_of(b, args.clearance))
        path = save(r, patch)
        if args.samples:
            write_json(SAMPLES / f"{r['build']['printer']}-{r['build']['id']}.json", r)
        if not args.quiet:
            show(r)
        print(f"  Saved {path}")
    if args.all:
        write_json(paths.OUT / "catalog.json", whole_catalog(cat))
        if args.samples:
            write_json(SAMPLES / "catalog.json", whole_catalog(cat))


if __name__ == "__main__":
    try:
        main()
    except catalog.CatalogError as e:
        sys.exit(str(e))
