"""Write catalog/toolhead-emu/assembly.toml: the planned toolhead, for tools/cad/step2glb.py.

    (cd tools/catalog; uv run python workshop.py ten-color)
    uv run --no-project python emu/make_toolhead.py
    uv run --no-project python tools/cad/fetch.py
    uv run --project tools/cad python -I tools/cad/step2glb.py --assembly catalog/toolhead-emu/assembly.toml

The parts come from printers/ten-color/parts.toml. The catalog's own numbers say where each goes:
how its CAD file is turned (`axes`), which point plugs in (`origin`), and where on the printer that
is. Nothing is placed by eye. The origin is the nozzle's tip.

The hotend, its duct and fan, the part fans and the lights aren't in the catalog. They're those of
the A4T model (catalog/toolhead-a4t/), which has the same cowling, moved to this one's origin.
"""

import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "tools/catalog"), str(ROOT / "tools/cad")]

from paths import LOCAL  # noqa: E402

# Which piece goes in which group, and which moves with the printhead.
GROUPS = {"carriage": "carriage", "body": "printhead", "holder": "cutter", "cutter": "cutter",
          "extruder": "extruder", "board-mount": "extruder", "toolboard": "extruder"}  # fmt: skip
FINISHES = {
    "carriage": {"MGN|rail": "steel", "": "printed_main"},
    "body": {"": "printed_main"},
    "holder": {"": "printed_main"},
    "cutter": {"blade|Blade": "steel", "": "aluminum"},
    "extruder": {"Motor|Shaft|Gear|gear": "steel", "Tension": "printed_accent", "": "printed_main"},
    "board-mount": {"": "printed_main"},
}


def rows(axes: str) -> list[list[int]]:
    """`x z -y` as the matrix that turns the file's coordinates into the part's."""
    out = []
    for word in axes.split():
        row = [0, 0, 0]
        row["xyz".index(word[-1])] = -1 if word[0] == "-" else 1
        out.append(row)
    return out


def inside(cowling: list[float]) -> list[str]:
    """What the A4T model has inside its cowling, for a cowling whose CAD origin is at `cowling`."""
    uses = tomllib.loads((ROOT / "catalog/toolhead-a4t/assembly.toml").read_text(encoding="utf-8"))["use"]
    theirs = next(u["move"] for u in uses if "Cowling" in u.get("file", ""))
    by = [a - b for a, b in zip(cowling, theirs, strict=True)]
    out = []
    for use in uses:
        if not use["group"].startswith(("tap_moving/a4t", "tap_moving/hotend")):
            continue
        if "Cowling" in use["file"] or re.match(r"M\d", use["file"]):  # those screws go into a Tap
            continue
        use["group"] = use["group"].replace("tap_moving", "printhead")
        use["move"] = [round(a + b, 3) + 0.0 for a, b in zip(use["move"], by, strict=True)]
        for cut in use.get("carve", {}).values():
            axis = "xyz".index(cut["axis"])
            across = [b for i, b in enumerate(by) if i != axis]
            cut["center"] = [round(a + b, 3) for a, b in zip(cut["center"], across, strict=True)]
            cut["between"] = [round(a + by[axis], 3) for a in cut["between"]]
        out += ["[[use]]", *(f"{key} = {inline(value)}" for key, value in use.items()), ""]
    return out


def inline(value) -> str:
    """A value as TOML on one line."""
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{json.dumps(k)} = {inline(v)}" for k, v in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(map(inline, value)) + "]"
    return json.dumps(value, ensure_ascii=False)


def main() -> None:
    data = json.loads((LOCAL / "catalog/ten-color/real.json").read_text(encoding="utf-8"))
    sources = tomllib.loads((ROOT / "catalog/schema/sources.toml").read_text(encoding="utf-8"))
    parts = {p["id"]: p for p in data["parts"]}

    def spec(piece: dict) -> dict:
        file = ROOT / f"catalog/parts/{piece['part']}.toml"
        return tomllib.loads(file.read_text(encoding="utf-8"))

    # The part whose file says where the nozzle is, seen from its own mount.
    tip = next([a + b for a, b in zip(p["at"], s["points"]["nozzle"]["at"], strict=True)]
               for p in parts.values() if p["at"] and (s := spec(p)).get("points", {}).get("nozzle"))  # fmt: skip
    out = ["# The planned toolhead of SIM ten-color. Written by emu/make_toolhead.py from the parts",
           "# catalog; change printers/ten-color/parts.toml or catalog/parts/, not this. The origin is",
           "# the nozzle's tip; X right, Y back, Z up, in mm.", "#",
           "# The hotend, fans and lights are those of catalog/toolhead-a4t/. The hotend and the two",
           "# part fans are stand-ins: don't measure from them.", "",
           'name = "toolhead-emu"', ""]  # fmt: skip
    wanted, seen = {}, set()
    for key, group in GROUPS.items():
        piece = parts[key]
        cad = spec(piece)["cad"]
        if "origin" not in cad:
            raise SystemExit(f"{key}: the catalog doesn't say where {cad['file']} goes")
        folder, _, name = cad["file"].partition("/")
        repo = sources[folder]
        path = next(f for f in repo["files"] if f.rpartition("/")[2] == name)
        source = {"a4t": f"emu-{piece['part']}"}.get(folder, f"emu-{folder}")
        wanted[source] = {"repo": repo["repo"], "commit": repo["commit"], "path": path,
                          "license": repo["license"], "note": f"For {piece['name']}"}  # fmt: skip
        turn = rows(cad.get("axes", "x y z"))
        at = [p - t for p, t in zip(piece["at"], tip, strict=True)]
        move = [round(at[i] - sum(turn[i][j] * cad.get("origin", [0, 0, 0])[j] for j in range(3)), 3) for i in range(3)]
        out += ["[[use]]", f'source = "{source}"', f'group = "{group}"', f"move = {move}"]
        if turn != rows("x y z"):
            out.append(f"rotate = {turn}")
        # The catalog leaves out the instance numbers that the file's own names have.
        pick = [f"*{t.strip('/').replace('/', '*/')}*" for t in cad.get("only", [])]
        if key == "extruder":  # The catalog only needs its outside. Here its gears show, too.
            pick.append("*Galileo Module*")
        if pick:
            out.append(f"pick = {json.dumps(pick)}")
        skip = [f"*{t}*" for t in cad.get("skip", [])]
        if skip:
            out.append(f"drop = {json.dumps(skip)}")
        if key == "body":
            cowling = move
        out.append(f'part_id = "{piece["part"]}"')
        if key == "toolboard":
            out.append('merge = "EBB36"')
        else:
            out.append("[use.finish]")
            out += [f'"{k or "."}" = "{v}"' for k, v in FINISHES[key].items()]
        out.append("")
        seen.add(source)
    out += inside(cowling)
    target = ROOT / "catalog/toolhead-emu/assembly.toml"
    target.parent.mkdir(exist_ok=True)
    target.write_text("\n".join(out), encoding="utf-8", newline="\n")
    # New sources, with an empty hash for fetch.py --record to fill in.
    file = ROOT / "catalog/sources.toml"
    text = file.read_text(encoding="utf-8")
    for source, entry in wanted.items():
        if f'[sources."{source}"]' not in text:
            text = text.rstrip("\n") + f'\n\n[sources."{source}"]\n'
            text += "".join(f"{k} = {json.dumps(v, ensure_ascii=False)}\n" for k, v in entry.items())
            text += 'sha256 = ""\n'
    file.write_text(text, encoding="utf-8", newline="\n")
    fetch = (ROOT / "tools/cad/fetch.py").read_text(encoding="utf-8")
    new = sorted({e["repo"] for e in wanted.values()} - set(re.findall(r'^    "([\w.-]+/[\w.-]+)",$', fetch, re.M)))
    print(f"Wrote {target.relative_to(ROOT)}: {len(seen)} CAD files")
    if new:
        print("Not on tools/cad/fetch.py's list yet:", ", ".join(new))


if __name__ == "__main__":
    main()
