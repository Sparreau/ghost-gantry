"""Write the ten-lane EMU's model files.

    uv run --no-project python emu/make_lanes.py assembly
    uv run --project tools/cad python -I tools/cad/step2glb.py --assembly catalog/emu/assembly.toml
    uv run --project tools/cad python -I emu/make_lanes.py structure

`assembly` writes catalog/emu/assembly.toml. The EMU's own CAD has five lanes: a left end, three
middles and a right end. Ten are the left end, eight middles and the right end, one lane's width
apart. `structure` measures the finished model and writes catalog/emu/changer.json: what turns in
each lane, about which axis, and where the filament runs (see its "about").
"""

import json
import struct
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LANES = 10
PITCH = 92.3
CAD = "Full Assembly - "
# Boards full of tiny parts, and what sits inside others where nobody sees it: most of the triangles.
DROP = ["*EBB + Holder*", "*MMB*", "*Neopixel Mini Button PCB*", "*Silkscreen*",
        "*M3 Threaded Insert*", "*688_Bearing", "*688_Bearing (1)*", "*Foam cord*", "*Square thin nut*"]  # fmt: skip
FINISH = {
    "PETG Sheet": "plastic_clear",  # the lid's window
    r"17HE08": "steel_black",
    r"Drive Gear|Bearing|MR\d|Spring|DIN|screw|washer|stand-off": "steel",
    "RenderSpool": "plastic",  # the page can give it the color of the lane's filament
    "PTFE": "ptfe",
    "Roller|TPU|CDR|Foot|Rubber": "rubber",
    r"Box_Lid|\[a\]|Button|Latch|Hatch": "printed_accent",
    "WAGO|Switch|Fan|ECAS|/Main body|Release": "plastic_black",
    "_Base|Main_Body|Mount|holder|axle|border|Logo|Bushing": "printed_main",
}  # fmt: skip


def assembly() -> None:
    out = ["# Ten lanes of the EMU filament changer, from its own five-lane CAD. Written by",
           "# emu/make_lanes.py. The first lane is on the left, seen from the front. X right, Y back,",
           "# Z up, in mm, with the CAD's own origin.", "",
           'name = "emu-ten-lanes"', 'quality = "normal"  # it stands beside the printer', ""]  # fmt: skip
    for lane in range(LANES):
        kind, base = ("Left", 0) if lane == 0 else ("Right", 4) if lane == LANES - 1 else ("Extender", 1)
        out += ["[[use]]", 'source = "emu-five-lanes"', f'group = "lane{lane}"',
                f'pick = ["{CAD}{kind} <1>"]', f"drop = {json.dumps(DROP)}",
                f"move = [{(lane - base) * PITCH:.1f}, 0, 0]", 'part_id = "emu-changer"', ""]  # fmt: skip
    out.append("[finish]")
    out += [f"{json.dumps(k)} = {json.dumps(v)}" for k, v in FINISH.items()]
    file = ROOT / "catalog/emu/assembly.toml"
    file.write_text("\n".join(out) + "\n", encoding="utf-8", newline="\n")


def nodes(glb: Path) -> list[dict]:
    data = glb.read_bytes()
    size = struct.unpack("<I", data[12:16])[0]
    return json.loads(data[20 : 20 + size])["nodes"]


def structure() -> None:
    sys.path.insert(0, str(ROOT / "tools/cad"))
    from paths import LOCAL

    found = nodes(LOCAL / "models/emu-ten-lanes.glb")
    parent = {c: i for i, n in enumerate(found) for c in n.get("children", [])}

    def lane_of(i: int) -> str:
        while i in parent:
            i = parent[i]
            if found[i].get("name", "").startswith("lane"):
                return found[i]["name"]
        return ""

    parts: dict[str, list] = {}
    for i, n in enumerate(found):
        if "bbox_mm" in n.get("extras", {}):
            low, high = n["extras"]["bbox_mm"]
            middle = [round((a + b) / 2, 2) for a, b in zip(low, high, strict=True)]
            size = [round(b - a, 1) for a, b in zip(low, high, strict=True)]
            parts.setdefault(lane_of(i), []).append((n["name"], middle, size))

    def all_of(lane: str, *words: str) -> list[tuple]:
        return [p for p in parts[lane] if any(w in p[0] for w in words)]

    lanes = []
    for i in range(LANES):
        lane, x = f"lane{i}", [1, 0, 0]
        (gear, at, _), *_ = all_of(lane, "Drive Gear")
        (spool, middle, size), *_ = all_of(lane, "RenderSpool")
        # A bit of filament sticks out below it, so the box's middle isn't the axis. Its top is rim.
        middle = [*middle[:2], round(middle[2] + (size[2] - size[1]) / 2, 2)]
        run = [p[1] for word in ("PTFE-In", "PTFE-Exit") for p in all_of(lane, word)[:1]]
        lanes.append({
            "group": lane,
            "gear": {"part": gear, "center": at, "axis": x, "radius": 3.62},
            "spool": {"part": spool, "center": middle, "axis": x, "radius": size[1] / 2,
                      "hub_radius": 50.0, "width": size[0]},
            "rollers": [{"part": n, "center": c, "axis": x, "radius": round(s[2] / 2, 1)}
                        for n, c, s in all_of(lane, "Roller_EMU", "Idler_Roller_x2")],
            "filament": run,
        })  # fmt: skip
    about = (
        "Lane i is changer.lanes[i] in simd's frames. With `fed` mm of filament fed since the start "
        "(what `left` has gone down by), the gear has turned fed / radius, and the spool fed / the "
        "radius its winding has then, both about `axis` through `center`. The rollers touch the "
        "spool, so they turn the other way, by the ratio of the radii. `filament` is where it goes "
        "in before the gear and comes out after it. The gear's radius is its rotation_distance / "
        "2 pi: where its teeth bite. `hub_radius` is a guess."
    )
    out = {"about": about, "model": "emu-ten-lanes.glb",
           "units": "mm, CAD axes: X right, Y back, Z up", "lane_pitch": PITCH, "lanes": lanes}  # fmt: skip
    # As simd has them. A lane's own tube is `lane` long, and `lane_pitch` more for each lane from the middle.
    path = tomllib.loads((ROOT / "printers/ten-color/machine.toml").read_text(encoding="utf-8"))["machine"]
    out["tubes"] = {"known": "guess", "lane": path["changer"]["lane_tube_mm"], "shared": path["changer"]["shared_tube_mm"],
                    "gears_to_nozzle": path["filament"]["gears_mm"]}  # fmt: skip
    file = ROOT / "catalog/emu/changer.json"
    file.write_text(json.dumps(out, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(lanes)} lanes, a row {LANES * PITCH + 10:.0f} mm wide")


if __name__ == "__main__":
    {"assembly": assembly, "structure": structure}[sys.argv[1]]()
