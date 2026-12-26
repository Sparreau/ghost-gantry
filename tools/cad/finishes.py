"""What each part is made of, so the web scene can give it a real material.

`finish_of` guesses from the part's name; an assembly's own rules come first. Colors here are
placeholders (sRGB) for now: they only make the raw .glb readable.
"""

import re

# name: (what it is, sRGB color, metallic, roughness)
FINISHES = {
    "printed_main": ("3D printed, main color", "#1b1b1d", 0.0, 0.6),
    "printed_accent": ("3D printed, accent color", "#b3121d", 0.0, 0.55),
    "printed_clear": ("3D printed, translucent (light diffusers)", "#e9e9e4", 0.0, 0.5),
    "steel": ("Bare steel: shafts, rails, bearings, gears", "#b9bcc0", 1.0, 0.28),
    "steel_black": ("Black oxide steel: screws", "#26262a", 0.9, 0.42),
    "steel_zinc": ("Zinc plated steel: nuts, washers", "#c9ccd0", 1.0, 0.35),
    "aluminum": ("Bare machined aluminum", "#d0d3d6", 1.0, 0.35),
    "aluminum_black": ("Black anodized aluminum", "#18181a", 0.85, 0.45),
    "brass": ("Brass: threaded inserts, nozzles", "#c9a24b", 1.0, 0.3),
    "copper": ("Copper alloy, often nickel plated", "#c98a63", 1.0, 0.3),
    "magnet": ("Nickel plated magnet", "#cdd0d2", 1.0, 0.2),
    "rubber": ("Rubber: belts, seals, feet", "#161616", 0.0, 0.85),
    "silicone": ("Silicone: hotend sock, heater mat", "#2b4d8c", 0.0, 0.7),
    "ptfe": ("PTFE tube", "#f1f1ec", 0.0, 0.45),
    "nylon": ("Nylon or acetal, white", "#e6e4dc", 0.0, 0.5),
    "plastic_black": ("Molded black plastic: fans, connectors, wheels", "#1d1d1f", 0.0, 0.5),
    "plastic": ("Molded plastic in the CAD's own color", "#9a9a9a", 0.0, 0.45),
    "metal": ("Metal in the CAD's own color", "#b9bcc0", 1.0, 0.35),
    "plastic_clear": ("Clear acrylic or polycarbonate panel", "#dfe6ea2e", 0.0, 0.08),
    "panel_black": ("Black panel: acrylic, ACM or coroplast", "#141416", 0.0, 0.35),
    "pei": ("Spring steel sheet with textured PEI", "#7d6129", 0.4, 0.62),
    "pcb": ("Circuit board with components; colors come from the CAD", "#14331f", 0.0, 0.5),
    "electronics": ("Mixed device; colors come from the CAD", "#5a5a5e", 0.0, 0.5),
    "unknown": ("Not worked out; colors come from the CAD", "#8a8a8e", 0.0, 0.6),
}
# These keep the colors in the CAD file, face by face.
KEEPS_CAD_COLOR = {"pcb", "electronics", "plastic", "metal", "unknown"}

RULES = [
    (r"insert", "brass"),
    (r"nylon", "nylon"),
    (r"\b(shcs|bhcs|fhcs|thumb ?screw|set ?screw|din ?91[2-6]|iso ?(4762|7380|10642))\b", "steel_black"),
    (r"\bm[2-6](\.5)? ?x ?\d+|screw|\bbolt", "steel_black"),
    (r"\bnut\b|washer|shim\b|t-?nut", "steel_zinc"),
    (r"magnet", "magnet"),
    (r"ptfe|bowden tube", "ptfe"),
    (r"bearing|\bball\b|\bring\b|shield|pin\b|stift|shaft|spring|gear|\brod\b", "steel"),
    (r"\bmgn ?\d|\brail\b", "steel"),
    (r"\bbelt\b(?!.*(cover|clamp|clip))|rubber|seal\b|o-?ring", "rubber"),
    (r"pcb|toolboard|kicad|jst|\b[rcl]_\d{4}", "pcb"),
    (r"extrusion|hfsb|2020|1515", "aluminum_black"),
    (r"nema|stepper|motor\b|fan\b|switch|sensor", "electronics"),
]  # fmt: skip
_RULES = [(re.compile(p, re.I), f) for p, f in RULES]


def finish_of(name: str) -> str:
    return next((finish for rule, finish in _RULES if rule.search(name)), "unknown")


def linear(hexcolor: str) -> tuple:
    """#rrggbb or #rrggbbaa to linear RGBA."""
    c = [int(hexcolor[i : i + 2], 16) / 255 for i in (1, 3, 5)]
    alpha = int(hexcolor[7:9], 16) / 255 if len(hexcolor) > 7 else 1.0
    return (*(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c), alpha)


def srgb_hex(color) -> str:
    c = [min(max(float(v), 0), 1) for v in color[:3]]
    c = [12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055 for v in c]
    return "".join(f"{round(v * 255):02x}" for v in c)
