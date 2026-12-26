"""Write local/models/README.md: what each .glb holds, its node names, triangles and materials.

    uv run --project tools/cad python -I tools/cad/describe.py
"""

import sys
import tomllib
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import glb  # noqa: E402
from finishes import FINISHES  # noqa: E402
from paths import CATALOG, LOCAL  # noqa: E402

LEVELS = 4
INTRO = """# Models

Written by `tools/cad/describe.py` from the files themselves ({when} UTC). Don't edit by hand.

- **Units and axes:** meters, Y up (glTF). CAD (x right, y back, z up) in mm is glTF (x, z, -y) / 1000.
- **Nodes:** groups, then one node per part with its CAD name and its place, then its detail levels as
  children: `<part>__lod0` (close-up), `__lod1` (whole toolhead), `__lod2` (whole
  printer) and, only where it saves enough, `__lod3` (shadows, small views; without one, use lod2).
  **Show one level at a time.** Repeated parts share meshes, so they can be drawn as instances.
- **Names in three.js:** `GLTFLoader` changes spaces and `. : / [ ]` in `object.name` and adds `_1` to
  repeats. The CAD name is kept in `object.userData.name`, and everything under `extras` lands in
  `object.userData`.
- **`userData` on a part:** `cad_path`, `bbox_mm` (min and max, CAD axes), `source`, `license`,
  `finish`, sometimes `note` and `hidden` (`docs/architecture.md`, "Models"). On a level: `lod`, `triangles`.
- **Materials:** the material's name is the finish in the table below, so assign real materials by
  name. Colors are placeholders until the photos. For finishes marked "CAD color", the
  materials are named `cad_<rrggbb>` or `metal_<rrggbb>` and hold the color from the CAD file.
- **Normals** come from the exact CAD surfaces. Don't recompute them. There are no UVs and no tangents.
- **License:** each part's `license`; `catalog/sources.toml` has them all. Some state none. Private use only.
"""


def main() -> None:
    folder = LOCAL / "models"
    out = [INTRO.format(when=datetime.now(UTC).strftime("%Y-%m-%d %H:%M"))]
    out += ["## Finishes\n", "| Material name | What it is |", "|---|---|"]
    keep = {"pcb", "electronics", "plastic", "metal", "unknown"}
    out += [f"| `{k}`{' (CAD color)' if k in keep else ''} | {v[0]} |" for k, v in FINISHES.items()]
    for path in sorted(folder.glob("*.glb")):
        if path.stem == "voron24":
            out.append("\n## voron24.glb\n\nOld: a 350 from before frames were named by size. Don't use it.\n")
            continue
        out.append(section(path))
        singles = sorted((folder / path.stem).glob("*.glb"))
        if singles:
            out.append(f"Each different part is also alone in `{path.stem}/`, at its own CAD origin: "
                       f"{len(singles)} files.\n")  # fmt: skip
    (folder / "README.md").write_text("\n".join(out), encoding="utf-8", newline="\n")
    print(folder / "README.md")


def section(path: Path) -> str:
    doc, _ = glb.read(path)
    nodes = doc["nodes"]
    groups: dict[str, dict] = {}
    total = [0] * LEVELS
    stored: dict[int, tuple] = {}
    count = 0

    def walk(i: int, group: str) -> None:
        nonlocal count
        n = nodes[i]
        e = n.get("extras", {})
        kids = n.get("children", [])
        if "cad_path" not in e:
            for k in kids:
                walk(k, f"{group}/{n['name']}" if group else n["name"])
            return
        count += 1
        tris = [0] * LEVELS
        for k in kids:
            level = nodes[k]["extras"]
            tris[level["lod"]] = level["triangles"]
            stored[nodes[k]["mesh"]] = (level["lod"], level["triangles"])
        for k in range(LEVELS):
            total[k] += tris[k] or tris[k - 1]  # a part without lod3 is drawn at lod2
        key = (n["name"], e["finish"], tuple(tris), e.get("note", ""))
        row = groups.setdefault(group, {}).setdefault(key, [0, e["source"]])
        row[0] += 1

    for i in doc["scenes"][0]["nodes"]:
        walk(i, "")
    kept = [sum(t for lod, t in stored.values() if lod == k) for k in range(LEVELS)]
    lines = [f"\n## {path.name}\n",
             f"{count} parts, {len({m for m, (lod, _) in stored.items() if lod == 0})} different, "
             f"{path.stat().st_size / 1e6:.1f} MB, {len(nodes)} nodes, {len(doc['materials'])} materials.\n",
             "| | lod0 | lod1 | lod2 | lod3 |", "|---|---|---|---|---|",
             "| Triangles drawn | " + " | ".join(f"{v:,}" for v in total) + " |",
             "| Triangles stored | " + " | ".join(f"{v:,}" for v in kept) + " |"]  # fmt: skip
    extra = CATALOG / path.stem / "NOTES.md"
    if extra.exists():
        lines += ["", extra.read_text(encoding="utf-8").strip()]
    if count > 400:
        lines.append("\nPart list left out: see `catalog/" + path.stem + "/structure.json`.")
        return "\n".join(lines) + "\n"
    for group, rows in groups.items():
        lines += [f"\n### `{group}`\n", "| Node | Copies | Finish | Triangles (lod0/1/2/3) | From |",
                  "|---|---|---|---|---|"]  # fmt: skip
        notes = []
        for (name, finish, tris, note), (n, source) in sorted(rows.items(), key=lambda r: -r[0][2][0]):
            lines.append(f"| `{name}` | {n} | {finish} | {'/'.join(map(str, tris))} | {source} |")
            if note and note not in notes:
                notes.append(note)
        lines += ["", *(f"- {n}" for n in notes)] if notes else []
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    main()
