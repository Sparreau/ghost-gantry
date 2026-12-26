"""Builds the workshop room, bakes each light's effect on it, and exports it for the page.

  blender -b --factory-startup -P web/tools/room/build.py -- <local/scene-assets> <web/public/room> [quick|medium]

Writes room.glb, <atlas>-<light>.hdr (irradiance) and near-mask.png (what the room itself shades,
one channel per light). The page adds the toolhead's own light and shadow live. Units: meters. All
positions below are in the page's axes: X right, Y up, front +Z, bench top at 0.
"""
import json, math, random, sys
from pathlib import Path

import bmesh, bpy
import numpy as np
from mathutils import Matrix, Vector

args = sys.argv[sys.argv.index("--") + 1:]
ASSETS, OUT = Path(args[0]), Path(args[1])
QUICK = "quick" in args
LESS = 16 if QUICK else 6 if "medium" in args else 1
HERE = Path(__file__).resolve().parent
LIGHTS = json.loads((HERE / "../../src/scene/room-lights.json").read_text())["lights"]
random.seed(4)
OUT.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

B = lambda x, y, z: Vector((x, -z, y))  # page axes to Blender's


# --- Materials: plain ones carry their numbers, tiled ones a texture ---------------------------
def image(path, data=False):
    im = bpy.data.images.load(str(path), check_existing=True)
    if data: im.colorspace_settings.name = "Non-Color"
    return im


def material(name, color=(0.5, 0.5, 0.5), rough=0.5, metal=0.0, folder=None, tint=None, color_image=None, normal=1.0):
    if name in bpy.data.materials: return bpy.data.materials[name]
    m = bpy.data.materials.new(name)
    t = m.node_tree
    p = next(n for n in t.nodes if n.type == "BSDF_PRINCIPLED")
    p.inputs["Base Color"].default_value = (*color, 1)
    p.inputs["Roughness"].default_value = rough
    p.inputs["Metallic"].default_value = metal
    def tex(im):
        n = t.nodes.new("ShaderNodeTexImage"); n.image = im; return n
    if folder:
        c = image(ASSETS / folder / "color.jpg")
        if tint:
            c = c.copy(); c.name = f"{name}-color"
            px = np.empty(len(c.pixels), dtype=np.float32); c.pixels.foreach_get(px)
            px = px.reshape(-1, 4); lum = px[:, :3].mean(1, keepdims=True)
            keep, r, g, b, *contrast = tint   # color kept, then a tint, then how much of the pattern's contrast to keep
            flat = lum.mean() + (lum - lum.mean()) * (contrast[0] if contrast else 1)
            px[:, :3] = np.clip((flat + (px[:, :3] - lum) * keep) * np.array([r, g, b]), 0, 1)
            c.pixels.foreach_set(px.ravel()); c.update(); c.pack()
        t.links.new(tex(c).outputs["Color"], p.inputs["Base Color"])
        r = tex(image(ASSETS / folder / "rough.jpg", True)); s = t.nodes.new("ShaderNodeSeparateColor")
        t.links.new(r.outputs["Color"], s.inputs["Color"]); t.links.new(s.outputs["Green"], p.inputs["Roughness"])
        nm = t.nodes.new("ShaderNodeNormalMap"); nm.inputs["Strength"].default_value = normal
        t.links.new(tex(image(ASSETS / folder / "normal.jpg", True)).outputs["Color"], nm.inputs["Color"])
        t.links.new(nm.outputs["Normal"], p.inputs["Normal"])
    if color_image is not None: t.links.new(tex(color_image).outputs["Color"], p.inputs["Base Color"])
    return m


def painted(name, w, h, draw):
    """An image from a function of the pixel grid (row 0 at the bottom)."""
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    rgb = draw((x + 0.5) / w, (y + 0.5) / h)
    im = bpy.data.images.new(name, w, h, alpha=False)
    px = np.ones((h, w, 4), dtype=np.float32); px[..., :3] = np.clip(rgb, 0, 1)
    im.pixels.foreach_set(px.ravel()); im.update(); im.pack()
    return im


# --- Shapes -------------------------------------------------------------------------------------
objects = {"set": [], "near": []}


def finish(name, bm, mat, role, smooth=None, uv_scale=1.0, bevel=0.0):
    me = bpy.data.meshes.new(name)
    if bevel:
        edges = [e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0) > math.radians(40)]
        bmesh.ops.bevel(bm, geom=edges, offset=bevel, segments=2, profile=0.6, affect="EDGES", clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    uv = bm.loops.layers.uv.get("tile") or bm.loops.layers.uv.new("tile")
    if uv_scale:  # box projection, so tiled textures keep their real size
        for f in bm.faces:
            n = f.normal; k = max(range(3), key=lambda i: abs(n[i]))
            for l in f.loops:
                c = l.vert.co
                l[uv].uv = {0: (c.y, c.z), 1: (c.x, c.z), 2: (c.x, c.y)}[k]
                l[uv].uv = (l[uv].uv[0] / uv_scale, l[uv].uv[1] / uv_scale)
    bm.to_mesh(me); bm.free()
    ob = bpy.data.objects.new(name, me); scene.collection.objects.link(ob)
    me.materials.append(mat)
    if smooth is not None:
        for p in me.polygons: p.use_smooth = True
        me.set_sharp_from_angle(angle=math.radians(smooth))
    objects[role].append(ob)
    return ob


def box(name, lo, hi, mat, role="set", bevel=0.0015, uv_scale=1.0, turn=0.0, tilt=0.0):
    """A box from corner to corner. `turn` spins it about the vertical through its center (degrees)."""
    lo, hi = Vector(lo), Vector(hi); c = (lo + hi) / 2; s = hi - lo
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1, matrix=Matrix.Diagonal((s.x, s.z, s.y, 1)))
    ob = finish(name, bm, mat, role, smooth=35, uv_scale=uv_scale, bevel=min(bevel, min(s) * 0.4))
    ob.matrix_world = Matrix.Translation(B(*c)) @ Matrix.Rotation(math.radians(turn), 4, "Z") @ Matrix.Rotation(math.radians(tilt), 4, "X")
    return ob


def lathe(name, profile, mat, role="set", at=(0, 0, 0), axis="y", segments=96, closed=False, turn=0.0):
    """Spins (radius, height) points, in meters, around an axis through `at`."""
    bm = bmesh.new(); rings = []
    for r, h in profile:
        rings.append([bm.verts.new((r * math.cos(a), r * math.sin(a), h)) for a in (2 * math.pi * i / segments for i in range(segments))] if r > 1e-6 else [bm.verts.new((0, 0, h))])
    pairs = list(zip(rings, rings[1:])) + ([(rings[-1], rings[0])] if closed else [])
    for a, b in pairs:
        for i in range(segments):
            j = (i + 1) % segments
            q = [a[i % len(a)], a[j % len(a)], b[j % len(b)], b[i % len(b)]]
            q = [v for k, v in enumerate(q) if v not in q[:k]]
            if len(q) > 2: bm.faces.new(q)
    ob = finish(name, bm, mat, role, smooth=40, uv_scale=1.0)
    spin = {"y": Matrix.Identity(4), "x": Matrix.Rotation(math.pi / 2, 4, "Y"), "z": Matrix.Rotation(math.pi / 2, 4, "X")}[axis]
    ob.matrix_world = Matrix.Translation(B(*at)) @ Matrix.Rotation(math.radians(turn), 4, "Z") @ spin
    return ob


def tube(name, points, radius, mat, role="set", sides=10, smooth_path=6):
    """A round bar or cable through points."""
    p = [Vector(q) for q in points]
    if smooth_path and len(p) > 2:
        fine = []
        for i in range(len(p) - 1):
            a, b, c, d = p[max(i - 1, 0)], p[i], p[i + 1], p[min(i + 2, len(p) - 1)]
            for k in range(smooth_path):
                t = k / smooth_path
                fine.append(0.5 * ((2 * b) + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3))
        p = fine + [p[-1]]
    p = [B(*q) for q in p]
    bm = bmesh.new(); rings = []; up = Vector((0, 0, 1)); prev = None
    for i, q in enumerate(p):
        d = (p[min(i + 1, len(p) - 1)] - p[max(i - 1, 0)]).normalized()
        side = (prev - d * prev.dot(d)) if prev else d.cross(up if abs(d.z) < 0.9 else Vector((1, 0, 0)))
        side.normalize(); prev = side; other = d.cross(side)
        rings.append([bm.verts.new(q + (side * math.cos(a) + other * math.sin(a)) * radius) for a in (2 * math.pi * k / sides for k in range(sides))])
    for a, b in zip(rings, rings[1:]):
        for i in range(sides): bm.faces.new((a[i], a[(i + 1) % sides], b[(i + 1) % sides], b[i]))
    bm.faces.new(rings[0][::-1]); bm.faces.new(rings[-1])
    return finish(name, bm, mat, role, smooth=50)


def asset(folder, role, place):
    """A downloaded model, joined into one object. `place` is its matrix in Blender's axes."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(ASSETS / folder / f"{folder}.gltf"))
    new = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in new if o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for o in meshes: o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    if len(meshes) > 1: bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active; ob.name = folder
    # glTF files split every hard edge; weld them, or each scrap would need its own patch of light map.
    bm = bmesh.new(); bm.from_mesh(ob.data); bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5); bm.to_mesh(ob.data); bm.free()
    ob.matrix_world = place
    ob.data.uv_layers[0].name = "tile"
    for extra in [u.name for u in ob.data.uv_layers][1:]: ob.data.uv_layers.remove(ob.data.uv_layers[extra])
    objects[role].append(ob)
    return ob


# --- The room -----------------------------------------------------------------------------------
wall = material("wall", folder="painted_plaster_wall", tint=(0.15, 0.84, 0.84, 0.83), normal=0.6)
white = material("white paint", (0.72, 0.71, 0.68), 0.45)
floor = material("floor", folder="laminate_floor_02", tint=(0.7, 0.7, 0.68, 0.66))
oak = material("oak", folder="oak_veneer_01", tint=(0.72, 0.86, 0.85, 0.84, 0.8), normal=0.6)
black_metal = material("black metal", (0.02, 0.02, 0.022), 0.42)
steel = material("steel", (0.56, 0.55, 0.53), 0.28, 1.0)

X0, X1, Z0, Z1, Y0, Y1 = -1.75, 2.15, -0.42, 2.9, -0.92, 1.80
T = 0.06
box("back wall", (X0, Y0, Z0 - T), (X1, Y1, Z0), wall, uv_scale=1.4, bevel=0)
box("right wall", (X1, Y0, Z0), (X1 + T, Y1, Z1), wall, uv_scale=1.4, bevel=0)
box("front wall", (X0, Y0, Z1), (X1, Y1, Z1 + T), wall, uv_scale=1.4, bevel=0)
box("ceiling", (X0, Y1, Z0), (X1, Y1 + T, Z1), white, uv_scale=1.4, bevel=0)
box("floor", (X0, Y0 - T, Z0), (X1, Y0, Z1), floor, uv_scale=1.6, bevel=0)
box("skirting", (X0, Y0, Z0), (X1, Y0 + 0.09, Z0 + 0.014), white)
# The left wall, around the window.
w = LIGHTS[0]; wy, wz, ww, wh = w["position"][1], w["position"][2], w["width"], w["height"]
for i, (z0, z1, y0, y1) in enumerate([(Z0, wz - ww / 2 - 0.03, Y0, Y1), (wz + ww / 2 + 0.03, Z1, Y0, Y1), (wz - ww / 2 - 0.03, wz + ww / 2 + 0.03, Y0, wy - wh / 2 - 0.03), (wz - ww / 2 - 0.03, wz + ww / 2 + 0.03, wy + wh / 2 + 0.03, Y1)]):
    box(f"left wall {i}", (X0 - T, y0, z0), (X0, y1, z1), wall, uv_scale=1.4, bevel=0)
f = 0.045
for i, (z0, z1, y0, y1) in enumerate([(wz - ww / 2 - f, wz - ww / 2, wy - wh / 2 - f, wy + wh / 2 + f), (wz + ww / 2, wz + ww / 2 + f, wy - wh / 2 - f, wy + wh / 2 + f), (wz - ww / 2, wz + ww / 2, wy - wh / 2 - f, wy - wh / 2), (wz - ww / 2, wz + ww / 2, wy + wh / 2, wy + wh / 2 + f)]):
    box(f"window frame {i}", (X0 - T, y0, z0), (X0 + 0.062, y1, z1), white, bevel=0.003)
box("window sill", (X0 - T, wy - wh / 2 - f - 0.022, wz - ww / 2 - 0.09), (X0 + 0.13, wy - wh / 2 - f, wz + ww / 2 + 0.09), white, bevel=0.004)

# --- The bench and what's on the wall -----------------------------------------------------------
# The printer stands in the middle of the bench, its frame centered on x = 0, z = 0, 0.49 m wide.
BX0, BX1, BZ0, BZ1 = -1.20, 1.25, -0.36, 0.52
box("bench top", (BX0, -0.036, BZ0), (BX1, 0, BZ1), oak, role="near", bevel=0.003, uv_scale=0.62)
for x in (BX0 + 0.05, BX1 - 0.11):
    for z in (BZ0 + 0.05, BZ1 - 0.11): box("bench leg", (x, Y0, z), (x + 0.06, -0.036, z + 0.06), black_metal, bevel=0.003)
box("bench rail", (BX0 + 0.11, -0.10, BZ0 + 0.06), (BX1 - 0.11, -0.036, BZ0 + 0.09), black_metal)

SY = 0.800
box("shelf", (-1.02, SY, -0.42), (0.92, SY + 0.022, -0.19), oak, bevel=0.002, uv_scale=0.62)
for x in (-0.86, 0.74):
    box("bracket", (x, SY - 0.004, -0.42), (x + 0.028, SY, -0.21), black_metal)
    box("bracket back", (x, SY - 0.035, -0.42), (x + 0.028, SY, -0.416), black_metal)
b = LIGHTS[2]
box("light bar", (b["position"][0] - b["width"] / 2 - 0.02, SY - 0.017, b["position"][2] - 0.012), (b["position"][0] + b["width"] / 2 + 0.02, SY - 0.0005, b["position"][2] + 0.012), material("bar housing", (0.62, 0.62, 0.62), 0.35, 1.0), bevel=0.001)


def pegs(u, v):
    d = np.hypot((u * 8) % 1 - 0.5, (v * 8) % 1 - 0.5) * 25.4
    base = np.stack([np.full_like(u, 0.47), np.full_like(u, 0.48), np.full_like(u, 0.48)], -1)
    noise = np.random.default_rng(1).normal(0, 0.004, u.shape)[..., None]
    edge = np.clip((d - 3.0) / 0.35, 0, 1)[..., None]; ring = 1 - 0.14 * np.exp(-((d - 3.4) / 0.6) ** 2)[..., None]
    return (base + noise) * ring * edge + 0.17 * (1 - edge)


board = material("pegboard", rough=0.5, color_image=painted("pegboard", 1024, 1024, pegs))
box("pegboard", (-0.98, 0.040, Z0 + 0.012), (0.92, 0.755, Z0 + 0.018), board, uv_scale=0.0254 * 8)


def spool(name, at, filament, axis="z", turn=0.0, full=0.92, role="set", flange=None):
    flange = flange or black_metal
    R, r, W, t = 0.100, 0.0275, 0.066, 0.0035
    h = W / 2
    lathe(f"{name} spool", [(r, -h), (R - 0.001, -h), (R, -h + 0.001), (R, -h + t), (r + 0.008, -h + t), (r + 0.008, h - t), (R, h - t), (R, h - 0.001), (R - 0.001, h), (r, h)], flange, role, at, axis, closed=True, turn=turn)
    # Each winding is far finer than the light maps, so the grooves are painted instead of shaped.
    out = r + 0.008 + (R - r - 0.012) * full
    ob = lathe(f"{name} filament", [(r + 0.0081, -h + t)] + [(out + 0.0004 * math.sin(i * 1.7), -h + t + (W - 2 * t) * i / 6) for i in range(7)] + [(r + 0.0081, h - t)], filament, role, at, axis, turn=turn)
    side = W - 2 * t; ends = 0.006   # the flanges hide all but a rim of its ends
    ob["strip"] = [0.0] + [ends + side * i / 6 for i in range(7)] + [2 * ends + side, 2 * math.pi * out]   # heights in the light map, then the way around
    uv = ob.data.uv_layers["tile"].data  # a lathe's own axis is its local Z
    for l in ob.data.loops: uv[l.index].uv = (ob.data.vertices[l.vertex_index].co.z / 0.0560 + 0.5, 0.5)


plastics = {"red": (0.42, 0.013, 0.010), "black": (0.012, 0.012, 0.013), "white": (0.70, 0.69, 0.66), "gray": (0.16, 0.165, 0.17), "orange": (0.62, 0.16, 0.02), "blue": (0.02, 0.07, 0.25)}


def windings(rgb):
    def draw(u, v):
        d = np.abs((u * 32) % 1 - 0.5) * 2; row = np.floor(u * 32).astype(int) % 32
        tone = np.random.default_rng(6).uniform(0.88, 1.08, 32)[row] * (1 - 0.62 * np.clip((d - 0.55) / 0.45, 0, 1) ** 1.6)
        s = np.array([12.92 * c if c < 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055 for c in rgb])
        return s * tone[..., None] ** (1 / 2.2)
    return draw


fil = {k: material(f"filament {k}", v, 0.36, color_image=painted(f"filament {k}", 1024, 8, windings(v))) for k, v in plastics.items()}
clear = material("spool smoke", (0.05, 0.05, 0.055), 0.25)
card = material("spool card", (0.33, 0.23, 0.14), 0.75)
top = SY + 0.022
for x, c, fl, fu, tn in [(-0.90, "black", clear, 0.95, 3), (-0.815, "red", clear, 0.80, -2), (-0.73, "gray", card, 0.98, 2), (-0.645, "white", card, 0.62, 0), (-0.56, "black", clear, 0.45, -3), (0.36, "orange", card, 0.90, 2), (0.445, "blue", clear, 0.7, -1), (0.53, "black", card, 0.97, 1)]:
    spool(f"shelf {c}", (x, top + 0.1002, -0.305), fil[c], axis="x", turn=tn, full=fu, flange=fl)
asset("cardboard_box_01", "set", Matrix.Translation(B(-0.22, top + 0.004, -0.300)) @ Matrix.Rotation(math.radians(84), 4, "Z") @ Matrix.Scale(0.50, 4))
asset("potted_plant_04", "set", Matrix.Translation(B(-0.98, 0, -0.17)) @ Matrix.Rotation(math.radians(40), 4, "Z") @ Matrix.Scale(1.15, 4))

# On the pegboard. Hooks are 25.4 mm apart.
hook = lambda x, y: tube("hook", [(x, y, Z0 + 0.018), (x, y, Z0 + 0.040), (x, y + 0.010, Z0 + 0.046)], 0.0016, steel, sides=8, smooth_path=3)
upright = Matrix.Rotation(math.pi, 4, "X")
asset("pliers", "set", Matrix.Translation(B(0.441, 0.465, Z0 + 0.030)) @ Matrix.Rotation(math.radians(4), 4, "Y"))
hook(0.429, 0.453); hook(0.454, 0.453)
asset("screwdriver", "set", Matrix.Translation(B(0.556, 0.493, Z0 + 0.034)) @ upright)
hook(0.544, 0.465); hook(0.568, 0.465)
for i in range(7):  # hex keys, largest first
    x = -0.660 + i * 0.030; r = 0.0042 - i * 0.0005; L = 0.150 - i * 0.012
    tube("hex key", [(x, 0.530 - L, Z0 + 0.030), (x, 0.522, Z0 + 0.030), (x, 0.530, Z0 + 0.034), (x, 0.532, Z0 + 0.062 - i * 0.003)], r, black_metal, sides=6, smooth_path=4)
box("hex key holder", (-0.680, 0.492, Z0 + 0.018), (-0.460, 0.510, Z0 + 0.040), material("holder gray", (0.06, 0.06, 0.064), 0.42), bevel=0.002)
# A small cable coil.
tube("cable coil", [(0.720 + 0.052 * math.cos(a) + random.uniform(-.002, .002), 0.420 + 0.058 * math.sin(a), Z0 + 0.026 + a * 0.0009) for a in np.linspace(math.pi / 2, math.pi / 2 + 8 * math.pi, 64)], 0.0022, material("cable", (0.014, 0.014, 0.015), 0.5), sides=8, smooth_path=2)
hook(0.720, 0.470)

# --- On the bench -------------------------------------------------------------------------------


def mat_print(u, v):
    x, y = u * 600, v * 450  # mm
    line = lambda c, every, w: np.clip(1.2 - np.abs((c + every / 2) % every - every / 2) / w, 0, 1)
    inside = (x > 14) & (x < 586) & (y > 14) & (y < 436)
    g = np.maximum(line(x, 10, .16), line(y, 10, .16)) * .38
    g = np.maximum(g, np.maximum(line(x, 50, .26), line(y, 50, .26)) * .75) * inside
    noise = np.random.default_rng(2); n = noise.normal(0, .004, u.shape)
    base = np.stack([.060 + n, .072 + n, .074 + n], -1)
    for _ in range(70):  # knife marks
        cx, cy, a, L = noise.uniform(40, 560), noise.uniform(40, 410), noise.uniform(0, math.pi), noise.uniform(20, 160)
        dx, dy = x - cx, y - cy; al = dx * math.cos(a) + dy * math.sin(a); ac = np.abs(-dx * math.sin(a) + dy * math.cos(a))
        base += (np.clip(1 - ac / .3, 0, 1) * (np.abs(al) < L / 2) * noise.uniform(.02, .07))[..., None]
    c = np.array([.60, .62, .58])
    return base * (1 - g[..., None]) + c * g[..., None]


mat_img = painted("cutting mat", 2048, 1536, mat_print)
mat_ob = box("cutting mat", (0.33, 0.0, -0.25), (0.93, 0.0025, 0.20), material("cutting mat", rough=0.58, color_image=mat_img), role="near", bevel=0.0008, turn=-2.0)
uv = mat_ob.data.uv_layers["tile"].data
for p in mat_ob.data.polygons:
    for li in p.loop_indices:
        c = mat_ob.data.vertices[mat_ob.data.loops[li].vertex_index].co; uv[li].uv = (c.x / 0.6 + 0.5, c.y / 0.45 + 0.5)

spool("bench red", (-0.54, 0.0332, -0.02), fil["red"], axis="y", full=0.86, flange=clear)
tube("loose filament", [(-0.54 - 0.088, 0.045, -0.02), (-0.61, 0.052, 0.09), (-0.52, 0.020, 0.17), (-0.44, 0.0012, 0.16), (-0.40, 0.0012, 0.09)], 0.000875, fil["red"], sides=8, smooth_path=10)
asset("desk_lamp_arm_01", "set", Matrix.Translation(B(0.990, 0.004, 0.300)) @ Matrix.Rotation(math.radians(90), 4, "Z") @ Matrix.Scale(1.3, 4))
spool("bench black", (-0.76, 0.1002, -0.24), fil["black"], axis="z", turn=14, full=0.7, flange=card)

# A tray of screws, front right, and calipers on the mat.
tray = material("tray", (0.03, 0.03, 0.032), 0.4)
tx, tz = 0.42, 0.34
box("tray base", (tx - 0.055, 0, tz - 0.035), (tx + 0.055, 0.0016, tz + 0.035), tray, turn=-14)
for sx, sz, lx, lz in [(0, -0.035, 0.112, 0.0016), (0, 0.035, 0.112, 0.0016), (-0.055, 0, 0.0016, 0.070), (0.055, 0, 0.0016, 0.070), (0.0, 0, 0.0014, 0.070)]:
    a = math.radians(14); cx, cz = sx * math.cos(a) - sz * math.sin(a), sx * math.sin(a) + sz * math.cos(a)
    box("tray wall", (tx + cx - lx / 2, 0, tz + cz - lz / 2), (tx + cx + lx / 2, 0.012, tz + cz + lz / 2), tray, turn=-14, bevel=0.0004)
screw = material("screw black", (0.05, 0.048, 0.047), 0.34, 0.85)
head = [(0, 0.0012), (0.0011, 0.0012), (0.00135, 0.0030), (0.0026, 0.0030), (0.00275, 0.00285), (0.00275, 0.0), (0.00148, 0.0), (0.00148, -0.012), (0.0012, -0.0125), (0, -0.0125)]
for i in range(26):
    u, v = random.uniform(-0.047, 0.047), random.uniform(-0.028, 0.028); a = math.radians(14)
    ob = lathe("tray screw", head, screw, at=(tx + u * math.cos(a) - v * math.sin(a), 0.0044 + random.uniform(0, 0.003), tz + u * math.sin(a) + v * math.cos(a)), segments=20)
    ob.matrix_world = ob.matrix_world @ Matrix.Rotation(random.uniform(0, 6.28), 4, "Z") @ Matrix.Rotation(math.radians(random.uniform(80, 100)), 4, "X")


def caliper(at, turn):
    parts = []
    M = Matrix.Translation(B(*at)) @ Matrix.Rotation(math.radians(turn), 4, "Z")
    def bar(name, lo, hi, m, bevel=0.0006):
        ob = box(name, lo, hi, m, bevel=bevel); ob.matrix_world = M @ ob.matrix_world; parts.append(ob)
    bar("caliper beam", (-0.115, 0.003, -0.008), (0.115, 0.0065, 0.008), steel)
    bar("caliper jaw", (-0.115, 0.003, 0.008), (-0.098, 0.0065, 0.048), steel)
    bar("caliper jaw", (-0.076, 0.003, 0.008), (-0.060, 0.0065, 0.048), steel)
    bar("caliper jaw", (-0.112, 0.003, -0.024), (-0.102, 0.0060, -0.008), steel)
    bar("caliper jaw", (-0.075, 0.003, -0.024), (-0.066, 0.0060, -0.008), steel)
    bar("caliper body", (-0.076, 0.0, -0.013), (0.000, 0.0125, 0.017), material("caliper body", (0.016, 0.016, 0.017), 0.45), 0.0018)
    bar("caliper screen", (-0.068, 0.0126, -0.007), (-0.026, 0.0129, 0.006), material("caliper screen", (0.27, 0.30, 0.26), 0.12), 0.0001)
    for i in range(2): bar("caliper key", (-0.021 + i * 0.010, 0.0125, -0.002), (-0.014 + i * 0.010, 0.0134, 0.005), material("caliper key", (0.22, 0.23, 0.24), 0.5), 0.0004)


caliper((0.66, 0.0026, 0.05), -24)

# --- Light surfaces -----------------------------------------------------------------------------
emitters = {}
for l in LIGHTS:
    p, t = B(*l["position"]), B(*l["target"]); d = (t - p).normalized()
    m = bpy.data.materials.new(f"light {l['name']}"); tr = m.node_tree; tr.nodes.clear()
    e = tr.nodes.new("ShaderNodeEmission"); g = tr.nodes.new("ShaderNodeNewGeometry"); x = tr.nodes.new("ShaderNodeMath"); x.operation = "SUBTRACT"; x.inputs[0].default_value = 1
    tr.links.new(g.outputs["Backfacing"], x.inputs[1]); mul = tr.nodes.new("ShaderNodeMath"); mul.operation = "MULTIPLY"; mul.inputs[1].default_value = 0
    tr.links.new(x.outputs[0], mul.inputs[0]); tr.links.new(mul.outputs[0], e.inputs["Strength"])
    tr.links.new(e.outputs[0], tr.nodes.new("ShaderNodeOutputMaterial").inputs["Surface"])
    bm = bmesh.new(); right = d.cross(Vector((0, 0, 1))).normalized(); up = right.cross(d)
    q = [bm.verts.new(p + right * sx * l["width"] / 2 + up * sy * l["height"] / 2) for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
    fc = bm.faces.new(q); fc.normal_update()
    if fc.normal.dot(d) < 0: fc.normal_flip()
    me = bpy.data.meshes.new(f"light {l['name']}"); bm.to_mesh(me); bm.free(); me.materials.append(m)
    ob = bpy.data.objects.new(f"light {l['name']}", me); scene.collection.objects.link(ob)
    emitters[l["name"]] = mul
# The downloaded bulb must not light the bake by itself.
for m in bpy.data.materials:
    for n in m.node_tree.nodes if m.node_tree else []:
        if n.type == "BSDF_PRINCIPLED" and not m.name.startswith("light "): n.inputs["Emission Strength"].default_value = 0

# The lamp came in orange, which would fight the red printer: make it graphite.
for m in bpy.data.materials:
    if m.name.startswith("desk_lamp_arm_01") and m.node_tree:
        for n in m.node_tree.nodes:
            if n.type == "TEX_IMAGE" and n.image and "diff" in n.image.name.lower():
                im = n.image; px = np.empty(len(im.pixels), dtype=np.float32); im.pixels.foreach_get(px); px = px.reshape(-1, 4)
                c = px[:, :3]; hi, lo = c.max(1), c.min(1); sat = (hi - lo) / np.maximum(hi, 1e-4); k = np.clip((sat - .35) / .25, 0, 1)[:, None]
                px[:, :3] = c * (1 - k) + (hi[:, None] * 0.17 + 0.02) * k; im.pixels.foreach_set(px.ravel()); im.update(); im.pack()

# --- Second set of texture coordinates, one atlas per role ---------------------------------------
WEIGHT = {"bench red": 2, "bench black": 2, "caliper": 3, "hex key": 1.6, "loose": 3, "floor": .22, "ceiling": .12, "right wall": .16, "front wall": .12, "back wall": .75, "left wall": .4, "window": .5, "bench leg": .25, "bench rail": .25, "skirting": .2, "desk_lamp": .9, "tray screw": .5, "potted": .5, "shelf": .8, "cable coil": .5, "hook": .5, "screwdriver": 1.5, "pliers": 1.5}


SIZE = {"set": 1280, "near": 1024}


def texels(o):
    """How long a meter of its largest face is in the light map."""
    d = o.data.uv_layers["light"].data; f = max(o.data.polygons, key=lambda f: f.area); u = [d[i].uv for i in f.loop_indices]
    return max(0.5 * abs(sum(p.x * q.y - q.x * p.y for p, q in zip(u, u[1:] + u[:1]))) / f.area, 1e-12) ** 0.5


def roll_out(o, scale):
    """Lays the side of a filament spool out in one piece: a seam would show as a step in its light."""
    along, n, d = list(o["strip"]), 96, o.data.uv_layers["light"].data
    for f in o.data.polygons:
        at = [(divmod(o.data.loops[l].vertex_index, n), l) for l in f.loop_indices]; last = any(j == n - 1 for (_, j), _ in at)
        for (i, j), l in at: d[l].uv = ((n if j == 0 and last else j) / n * along[-1] * scale, along[i] * scale)


def unwrap(role):
    obs = objects[role]
    bpy.ops.object.select_all(action="DESELECT")
    for o in obs:
        o.data.uv_layers.new(name="light"); o.data.uv_layers.active = o.data.uv_layers["light"]
        o.select_set(True)
    # Copies share nothing, so each gets its own light.
    bpy.context.view_layer.objects.active = obs[0]
    bpy.ops.object.make_single_user(object=True, obdata=True)
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    for o in obs:  # start from a box projection in meters: the unwrap leaves some faces as they were
        me = o.data; d = me.uv_layers["light"].data
        for f in me.polygons:
            k = max(range(3), key=lambda i: abs(f.normal[i])); i, j = [x for x in range(3) if x != k]
            for l in f.loop_indices:
                c = me.vertices[me.loops[l].vertex_index].co; d[l].uv = (c[i], c[j])
    bpy.ops.object.mode_set(mode="EDIT"); bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(60), island_margin=0.0, area_weight=0.0, scale_to_bounds=False, correct_aspect=False)
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.object.mode_set(mode="OBJECT")
    scale = texels(max(obs, key=lambda o: max(o.dimensions)))
    for o in obs:
        if "strip" in o: roll_out(o, scale)
        k = next((v for n, v in WEIGHT.items() if o.name.startswith(n)), 1.0)
        d = o.data.uv_layers["light"].data; a = np.empty(len(d) * 2, dtype=np.float32); d.foreach_get("uv", a); d.foreach_set("uv", a * k)
    bpy.ops.object.mode_set(mode="EDIT"); bpy.ops.mesh.select_all(action="SELECT"); bpy.ops.uv.select_all(action="SELECT")
    # Not rotated: with rotate, Blender 5.2 squashed the filament into lines as long as the map, which baked black
    # and left everything else a quarter of its size.
    bpy.ops.uv.pack_islands(rotate=False, scale=True, margin_method="FRACTION", margin=0.0014)
    bpy.ops.object.mode_set(mode="OBJECT")


for r in objects: unwrap(r)
for r in objects:  # a crowded atlas once left one texel per meter, so check
    o = max(objects[r], key=lambda o: max(o.dimensions))
    mm = 1000 / (texels(o) * SIZE[r]); print(f"@@ {r}: {o.name} gets a light-map pixel every {mm:.1f} mm", flush=True)
    assert mm < 10, "the light map is too crowded"

# --- Bakes --------------------------------------------------------------------------------------
scene.render.engine = "CYCLES"
cy = scene.cycles
prefs = bpy.context.preferences.addons["cycles"].preferences
for kind in ("OPTIX", "CUDA"):
    try: prefs.compute_device_type = kind; prefs.get_devices(); break
    except TypeError: pass
for d in prefs.devices: d.use = d.type != "CPU"
cy.device = "GPU"; cy.max_bounces = 10; cy.diffuse_bounces = 8; cy.sample_clamp_indirect = 20; cy.use_adaptive_sampling = False
scene.render.bake.margin = 6; scene.render.bake.use_clear = True


def bake(role, passes, samples):
    n = SIZE[role]; key = f"bake {role}"
    im = bpy.data.images.get(key) or bpy.data.images.new(key, n, n, float_buffer=True, is_data=True)
    for o in objects[role]:
        for s in o.material_slots:
            t = s.material.node_tree; node = t.nodes.get("bake") or t.nodes.new("ShaderNodeTexImage"); node.name = "bake"; node.image = im
            for x in t.nodes: x.select = False
            node.select = True; t.nodes.active = node
    bpy.ops.object.select_all(action="DESELECT")
    for o in objects[role]: o.select_set(True)
    bpy.context.view_layer.objects.active = objects[role][0]
    cy.samples = samples // LESS
    bpy.ops.object.bake(type="DIFFUSE", pass_filter=passes, uv_layer="light")
    a = np.empty(n * n * 4, dtype=np.float32); im.pixels.foreach_get(a)
    return smooth(a.reshape(n, n, 4)[..., :3].copy())


def smooth(a, sigma=0.9):
    """Takes the grain out of a light map. The 6 pixels of margin keep neighbors from bleeding in."""
    k = np.exp(-0.5 * (np.arange(-2, 3) / sigma) ** 2); k /= k.sum()
    for axis in (0, 1): a = sum(w * np.roll(a, i - 2, axis) for i, w in enumerate(k)).astype(np.float32)
    return a


def save(name, rgb, fmt="HDR"):
    h, w = rgb.shape[:2]
    im = bpy.data.images.new(name, w, h, float_buffer=fmt == "HDR", is_data=True)
    px = np.ones((h, w, 4), dtype=np.float32); px[..., :3] = rgb
    im.pixels.foreach_set(px.ravel()); im.file_format = fmt; im.filepath_raw = str(OUT / f"{name}.{'hdr' if fmt == 'HDR' else 'png'}"); im.save()


mask = np.ones((SIZE["near"], SIZE["near"], 3), dtype=np.float32)
everything = [o for r in objects.values() for o in r]
for k, l in enumerate(LIGHTS):
    for n, m in emitters.items(): m.inputs[1].default_value = 1.0 if n == l["name"] else 0.0
    # Irradiance is pi times what Blender calls diffuse light.
    save(f"set-{l['name']}", bake("set", {"DIRECT", "INDIRECT"}, 2048) * math.pi)
    save(f"near-{l['name']}", bake("near", {"INDIRECT"}, 2048) * math.pi)
    lit = bake("near", {"DIRECT"}, 1024)
    for o in everything: o.hide_render = o not in objects["near"][:1] and o not in objects["near"]
    free = bake("near", {"DIRECT"}, 1024)
    for o in everything: o.hide_render = False
    a, b = lit.mean(-1), free.mean(-1)
    mask[..., k] = np.where(b > 1e-5, np.clip(a / np.maximum(b, 1e-5), 0, 1), 1)
    print("@@ baked", l["name"], flush=True)
save("near-mask", mask, "PNG")

# --- Export -------------------------------------------------------------------------------------
for role, obs in objects.items():
    for o in obs:
        o["role"] = role
        for s in o.material_slots:
            n = s.material.node_tree.nodes.get("bake")
            if n: s.material.node_tree.nodes.remove(n)
# One mesh per role and material, so the room costs few draws.
for role in objects:
    groups = {}
    for o in objects[role]: groups.setdefault(tuple(s.material.name for s in o.material_slots), []).append(o)
    for i, (mats, obs) in enumerate(groups.items()):
        bpy.ops.object.select_all(action="DESELECT")
        for o in obs: o.select_set(True)
        bpy.context.view_layer.objects.active = obs[0]
        if len(obs) > 1: bpy.ops.object.join()
        bpy.context.view_layer.objects.active.name = f"{role}: {mats[0]}"
for o in list(bpy.data.objects):
    if o.name.startswith("light "): bpy.data.objects.remove(o)
bpy.ops.export_scene.gltf(filepath=str(OUT / "room.glb"), export_format="GLB", export_image_format="WEBP", export_image_quality=88, export_extras=True, export_yup=True, export_apply=True, export_animations=False, export_lights=False, export_cameras=False)
tris = sum(len(p.vertices) - 2 for o in bpy.data.objects if o.type == "MESH" for p in o.data.polygons)
print("@@ done", len([o for o in bpy.data.objects if o.type == "MESH"]), "meshes", tris, "triangles", flush=True)
