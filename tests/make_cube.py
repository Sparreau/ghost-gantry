"""Write G-code for a small test cube, using the printer's own PRINT_START and PRINT_END.

    uv run --no-project python tests/make_cube.py local/cube.gcode [--height 20] [--material ASA]

The start suits most Vorons: heat, G32 (home and level), PRINT_START.
Speeds are low, and temperatures are usual ones for the material. Every point is checked against a fixed box around the
middle of the bed, well inside any of the printers' limits. G-code is never committed.
"""

import argparse
import math
import sys
from pathlib import Path

FILAMENT_AREA = math.pi * (1.75 / 2) ** 2
WIDTH, LAYER = 0.45, 0.2
TRAVEL, FIRST, WALL, FILL = 200, 25, 60, 100  # mm/s
RETRACT = 0.4
SOLID_LAYERS = 4
SPARSE = 0.15
# Nozzle and bed, C. The nozzle's are what the simulated machine holds for usual: `MATERIALS` in
# core/sim-machine/src/config.rs. Much colder, and the purge line in PRINT_START grinds the filament.
TEMPERATURES = {"PLA": (215, 60), "PETG": (245, 80), "ABS": (255, 100), "ASA": (255, 100),
                "TPU": (230, 50), "PC": (275, 110)}  # fmt: skip
START = """\
M106 S0
M104 S150 ; warm, but cool enough to probe
M140 S{bed}
M190 S{bed}
M109 S150
; PRINT_START homes and levels. Probing with Tap cools the nozzle to 150, so it heats up after that.
PRINT_START
M109 S{nozzle}
G90
G21
M83 ; extruder distances are relative
"""


class Cube:
    def __init__(self, size: float, height: float, center: tuple[float, float]):
        self.lines: list[str] = []
        self.x0, self.y0 = center[0] - size / 2, center[1] - size / 2
        self.size, self.height = size, height
        self.at = (0.0, 0.0)

    def travel(self, x: float, y: float) -> None:
        self.check(x, y)
        self.lines += [f"G1 E-{RETRACT} F1800", f"G1 X{x:.3f} Y{y:.3f} F{TRAVEL * 60}",
                       f"G1 E{RETRACT} F1800"]  # fmt: skip
        self.at = (x, y)

    def line(self, x: float, y: float, speed: float) -> None:
        self.check(x, y)
        length = math.dist(self.at, (x, y))
        bead = (WIDTH - LAYER) * LAYER + math.pi * (LAYER / 2) ** 2
        extrude = length * bead / FILAMENT_AREA
        self.lines.append(f"G1 X{x:.3f} Y{y:.3f} E{extrude:.5f} F{speed * 60:.0f}")
        self.at = (x, y)

    def check(self, x: float, y: float) -> None:
        inside = self.x0 <= x <= self.x0 + self.size and self.y0 <= y <= self.y0 + self.size
        if not inside:
            raise ValueError(f"point outside the cube: {x}, {y}")

    def kind(self, name: str) -> None:
        self.lines += [f";TYPE:{name}", f";WIDTH:{WIDTH}"]

    def loop(self, inset: float, speed: float) -> None:
        a, b = self.x0 + inset, self.x0 + self.size - inset
        c, d = self.y0 + inset, self.y0 + self.size - inset
        self.travel(a, c)
        for x, y in ((b, c), (b, d), (a, d), (a, c)):
            self.line(x, y, speed)

    def infill(self, inset: float, spacing: float, rising: bool, speed: float) -> None:
        """Lines at 45 degrees, back and forth, clipped to the square inside the walls."""
        side = self.size - 2 * inset
        step = spacing * math.sqrt(2)
        flip = False
        c = step / 2
        while c < 2 * side:
            # The line u + v = c across the square 0..side.
            ends = [(max(0.0, c - side), min(c, side)), (min(c, side), max(0.0, c - side))]
            if flip:
                ends.reverse()
            points = [(u if rising else side - u, v) for u, v in ends]
            points = [(self.x0 + inset + u, self.y0 + inset + v) for u, v in points]
            if math.dist(*points) > WIDTH:
                self.travel(*points[0])
                self.line(*points[1], speed)
                flip = not flip
            c += step

    def build(self) -> list[str]:
        layers = round(self.height / LAYER)
        self.lines.append(f"SET_PRINT_STATS_INFO TOTAL_LAYER={layers}")
        for n in range(layers):
            z = (n + 1) * LAYER
            wall, fill = (FIRST, FIRST) if n == 0 else (WALL, FILL)
            self.lines += [";LAYER_CHANGE", f";Z:{z:.2f}", f";HEIGHT:{LAYER}",
                           f"SET_PRINT_STATS_INFO CURRENT_LAYER={n + 1}",
                           f"G1 Z{z:.2f} F600"]  # fmt: skip
            if n == 1:
                self.lines.append("M106 S128")
            self.kind("Inner wall")
            self.loop(WIDTH * 1.5, wall)
            self.kind("Outer wall")
            self.loop(WIDTH / 2, wall)
            solid = n < SOLID_LAYERS or n >= layers - SOLID_LAYERS
            kind = "Bottom surface" if n == 0 else "Top surface" if n == layers - 1 else None
            self.kind(kind or ("Internal solid infill" if solid else "Sparse infill"))
            self.infill(WIDTH * 2, WIDTH if solid else WIDTH / SPARSE, n % 2 == 0, fill)
        return self.lines


def make_cube(size: float = 20, height: float = 20, center: tuple[float, float] = (165, 165),
              material: str = "ASA", nozzle: int | None = None, bed: int | None = None) -> str:  # fmt: skip
    usual = TEMPERATURES[material]
    nozzle, bed = nozzle or usual[0], bed or usual[1]
    if not (5 <= size <= 40 and LAYER <= height <= 40 and nozzle <= 275 and bed <= 115):
        raise ValueError("a test cube is 5-40 mm, at most 275 C at the nozzle and 115 C at the bed")
    body = Cube(size, height, center).build()
    return "\n".join([
        "; generated by ghost-gantry tests/make_cube.py",
        f"; {size:g} x {size:g} x {height:g} mm cube, layer {LAYER} mm, line {WIDTH} mm",
        START.format(nozzle=nozzle, bed=bed),
        *body,
        f"G1 E-{RETRACT} F1800",
        f"G1 Z{height + 5:g} F600",
        "PRINT_END",
        "",
    ])  # fmt: skip


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("output", type=Path, help="put it under local/, which git ignores")
    parser.add_argument("--size", type=float, default=20)
    parser.add_argument("--height", type=float, default=20)
    parser.add_argument("--material", choices=TEMPERATURES, default="ASA")
    parser.add_argument("--nozzle", type=int, help="C; default: usual for the material")
    parser.add_argument("--bed", type=int, help="C; default: usual for the material")
    args = parser.parse_args()
    text = make_cube(args.size, args.height, material=args.material, nozzle=args.nozzle, bed=args.bed)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(text, encoding="utf-8", newline="\n")
    print(f"{args.output}: {len(text) // 1024} KB, {text.count(';LAYER_CHANGE')} layers")
    return 0


if __name__ == "__main__":
    sys.exit(main())
