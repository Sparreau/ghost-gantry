"""Placement of real CAD. Skipped where local/ doesn't have the files."""

import numpy as np
import pytest

import build
import clearance
import mesh
import paths


def bounds(solids):
    return np.min([s.lo for s in solids], 0), np.max([s.hi for s in solids], 0)


def need(part):
    if mesh.cad_file(part) is None:
        pytest.skip(f"local/cad has no {part['cad']['file']}: download the CAD: uv run python fetch.py, in tools/catalog")


def test_parts_that_share_a_mount_meet_there(cat):
    """The A4T's back touches the plane its mount is on; its top seat is flat 49 mm up."""
    part = cat.parts["a4t-cowling-bambu-o2-tap"]
    need(part)
    (body,) = mesh.placed(part)
    corners = body.points[body.faces]
    normal = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    area = np.linalg.norm(normal, axis=1) / 2
    flat = np.abs(np.abs(normal[:, 1]) / np.maximum(2 * area, 1e-12) - 1) < 1e-4
    back = flat & (np.abs(corners[:, :, 1]).max(1) < 0.01)
    assert area[back].sum() > 50  # mm2 lying exactly on the mounting plane


def test_the_two_front_idlers_mirror_each_other(cat):
    for name in ("bfi-24", "ramalama-24"):
        left, right = cat.parts[f"{name}-front-idler-left"], cat.parts[f"{name}-front-idler-right"]
        need(left)
        (llo, lhi), (rlo, rhi) = bounds(mesh.placed(left)), bounds(mesh.placed(right))
        assert llo[0] == pytest.approx(-rhi[0], abs=0.1) and lhi[0] == pytest.approx(-rlo[0], abs=0.1)
        assert lhi[0] < 27.5  # slimmer than the stock idler's 36 mm


def test_hulls_never_shrink_a_part(cat):
    part = cat.parts["ebb-sb2209-v10"]
    need(part)
    plain = {**part, "cad": {k: v for k, v in part["cad"].items() if k != "hull"}}
    for a, b in zip(bounds(mesh.placed(part)), bounds(mesh.placed(plain)), strict=True):
        assert np.allclose(a, b)


def test_converted_model_agrees_with_the_step_files(cat):
    """local/models/toolhead-galileo2.glb was made by other code from the same CAD: both must fit it together alike.

    The model's origin is a point on the X carriage, so only the parts' places relative to each other count.
    Both halves of Tap are here because one was once drawn 0.49 mm too high.
    """
    file = paths.MODELS / "toolhead-galileo2.glb"
    if not file.exists():
        pytest.skip("local/models has no toolhead-galileo2.glb: tools/cad/README.md says how to make it")
    printer = build.load(paths.MODDED / "parts.toml", cat)
    model = mesh.solids(file)
    apart = {}
    for pid, word in (
        ("carriage", "/Tap_Center_6mm_rods"),
        ("carriage", "/Tap_Front"),
        ("cover", "stealthburner_body"),
        ("extruder", "front_half_g2"),
        ("toolboard", "SB2209"),
    ):
        need(printer.pieces[pid].part)
        ours = [s for s in clearance.piece_solids(printer, printer.pieces[pid]) if word in s.name or word == "SB2209"]
        theirs = [p for path, p, _ in model if word in path]
        assert ours and theirs, word
        mine = bounds(ours)
        apart[word] = np.array([np.min([p.min(0) for p in theirs], 0) - mine[0], np.max([p.max(0) for p in theirs], 0) - mine[1]])
    middle = np.median([a.mean(0) for a in apart.values()], axis=0)
    for word, a in apart.items():
        # Tap and the Stealthburner are drawn 0.15 mm apart, front to back. Here they touch.
        assert np.allclose(a, middle, atol=(0.1, 0.2, 0.1)), (word, (a - middle).round(2).tolist())

