"""Check renders of a .glb, headless, in Blender 5.2.

    blender -b --factory-startup -P tools/cad/render.py -- model.glb out.png [--view 30,20]
        [--only REGEX] [--hide REGEX] [--lod 0] [--size 1600x1200] [--zoom 1.0] [--at x,y,z]
        [--clip REGEX] [--ghost REGEX] [--plain]

--view is degrees: the first turns around the model (0 = from the front), the second is height.
--at is a point to look at, in CAD millimeters. --only and --hide test a part's name and its
parents' names. --ghost draws parts see-through. --plain gives every part its own flat color.
"""

import argparse
import colorsys
import math
import re
import sys
import time
from pathlib import Path

import bpy
from mathutils import Matrix, Vector


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("glb")
    ap.add_argument("out")
    ap.add_argument("--view", default="30,20")
    ap.add_argument("--only")
    ap.add_argument("--hide")
    ap.add_argument("--ghost")
    ap.add_argument("--lod", type=int, default=0)
    ap.add_argument("--size", default="1600x1200")
    ap.add_argument("--zoom", type=float, default=1.0)
    ap.add_argument("--at")
    ap.add_argument("--plain", action="store_true")
    a = ap.parse_args(sys.argv[sys.argv.index("--") + 1 :])

    wait_for_gpu(Path(a.glb))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=a.glb)
    scene = bpy.context.scene

    shown = []
    for o in list(scene.objects):
        if o.type != "MESH":
            continue
        line = []
        p = o
        while p:
            line.append(re.sub(r"\.\d{3}$", "", p.name))
            p = p.parent
        text = "/".join(reversed(line))
        lod = re.search(r"__lod(\d)$", line[0])
        keep = not lod or int(lod[1]) == a.lod
        keep = keep and (not a.only or re.search(a.only, text, re.I))
        keep = keep and not (a.hide and re.search(a.hide, text, re.I))
        if not keep:
            o.hide_render = True
            continue
        shown.append(o)
        if a.ghost and re.search(a.ghost, text, re.I):
            paint(o, (0.6, 0.75, 0.9), 0.12)
        elif a.plain:
            h = (hash(text) % 997) / 997
            paint(o, colorsys.hsv_to_rgb(h, 0.55, 0.8), 1.0)
    if not shown:
        raise SystemExit("nothing to show")

    corners = [o.matrix_world @ Vector(c) for o in shown for c in o.bound_box]
    lo = Vector(min(c[i] for c in corners) for i in range(3))
    hi = Vector(max(c[i] for c in corners) for i in range(3))
    center, radius = (lo + hi) / 2, (hi - lo).length / 2
    if a.at:
        center = Vector(float(v) / 1000 for v in a.at.split(","))
    turn, up = (math.radians(float(v)) for v in a.view.split(","))
    # Blender's importer turns glTF back into Z up, so the CAD axes apply: front is -Y.
    look = Vector((math.sin(turn) * math.cos(up), -math.cos(turn) * math.cos(up), math.sin(up)))

    cam = bpy.data.objects.new("cam", bpy.data.cameras.new("cam"))
    scene.collection.objects.link(cam)
    cam.data.lens, cam.data.clip_start = 70, 0.001
    cam.data.clip_end = 100
    width, height = (int(v) for v in a.size.split("x"))
    fov = 2 * math.atan(18 / 70) * min(1, height / width)
    cam.location = center + look * (radius / math.sin(fov / 2) / a.zoom)
    cam.rotation_euler = (-look).to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam

    for angle, height_, power, size in ((-50, 45, 3.0, 0.4), (60, 30, 1.6, 0.8), (170, 50, 2.5, 0.5)):
        light = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
        light.data.energy, light.data.angle = power, size
        b, e = turn + math.radians(angle), math.radians(height_)
        d = Vector((math.sin(b) * math.cos(e), -math.cos(b) * math.cos(e), math.sin(e)))
        light.rotation_euler = (-d).to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(light)
    world = bpy.data.worlds.new("w")
    scene.world = world
    world.use_nodes = True
    bg = next(n for n in world.node_tree.nodes if n.type == "BACKGROUND")
    bg.inputs[0].default_value = (0.55, 0.58, 0.62, 1)
    bg.inputs[1].default_value = 0.8

    scene.render.engine = "BLENDER_EEVEE"
    scene.eevee.taa_render_samples = 32
    scene.view_settings.view_transform = "Standard" if a.plain else "AgX"
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.render.filepath = str(Path(a.out).resolve())
    bpy.ops.render.render(write_still=True)
    tris = sum(len(o.data.loop_triangles) or len(o.data.polygons) for o in shown)
    size = [round(v * 1000, 1) for v in hi - lo]
    print(f"RENDERED {a.out}: {len(shown)} meshes, {tris} triangles, {size} mm")


def paint(o, color, alpha) -> None:
    m = bpy.data.materials.new("check")
    m.use_nodes = True
    n = next(x for x in m.node_tree.nodes if x.type == "BSDF_PRINCIPLED")
    n.inputs["Base Color"].default_value = (*color, 1)
    n.inputs["Alpha"].default_value = alpha
    n.inputs["Roughness"].default_value = 0.55
    if alpha < 1:
        m.surface_render_method = "BLENDED"
    o.data = o.data.copy()
    o.data.materials.clear()
    o.data.materials.append(m)


def wait_for_gpu(near: Path) -> None:
    """Another agent may be measuring graphics speed: it leaves local/gpu.lock."""
    for folder in near.resolve().parents:
        lock = folder / "gpu.lock"
        for _ in range(60):
            if not lock.exists() or time.time() - lock.stat().st_mtime > 1200:
                break
            time.sleep(10)


if __name__ == "__main__":
    main()
