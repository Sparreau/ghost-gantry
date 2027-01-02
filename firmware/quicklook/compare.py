"""Compare the beads of a live print with a quick look at the same file.

    uv run --no-project --with numpy,scipy python firmware/quicklook/compare.py \\
        LIVE QUICK.dwql printers/voron-24/build.toml

LIVE is the port of a simulator that has just printed the file, such as 28200, or a file of its beads'
32-byte records, one after another. It's only read. Points are taken every 0.2 mm along every bead of one print, and the nearest plastic at the same height is
looked for in the other, both ways around. A live print follows the plate's shape, less and less the
higher it gets, so that's taken off its heights first.

    ... compare.py --identical ONE.dwql OTHER.dwql

says whether two quick looks have the same bytes in every array, such as with and without
`free-sent-messages.patch`: `quicklook.py` with `--stock`.
"""

import hashlib
import json
import struct
import sys
import tomllib
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "proof"))

from page import Page  # noqa: E402

BEAD = np.dtype([("a", "<f4", 3), ("b", "<f4", 3), ("w", "<u2"), ("h", "<u2"), ("c", "<u2"),
                 ("tool", "u1"), ("kind", "u1")])  # fmt: skip
TYPES = {"bead": BEAD, "f64": "<f8", "u32": "<u4", "f32": "<f4"}
EVERY_MM = 0.2
FROM_SLICER = [1, 2, 3, 4, 5, 7, 10, 11]
STRING = 9
# Heights count this much more than places, so that the layer below is never the nearest
UP = 5.0

# What counts as the same. It can't be exact: a live print starts from another place and time, so its
# steps fall at other moments, and beads around sharp corners are split elsewhere.
SAME_PLACE_MM = 0.10
SAME_WIDTH_MM = 0.05
SHARE = 0.99
SAME_VOLUME = 0.005
SAME_THREADS = 0.15
SAME_SAG_MM = 0.05
# A bead with ends this much apart in height is hanging, or climbing out of a sag
SLOPES_MM = 0.05
FEW = 20
# Klipper follows the plate up to the first height, and its average from the second on: `fade_start`
# and `fade_end` in both printers' [bed_mesh]
FADE_MM = (1.0, 5.0)


def load(path: Path) -> tuple[dict, dict]:
    data = path.read_bytes()
    assert data[:8] == b"DWQUICK1", f"{path} isn't a quick look"
    n = struct.unpack("<I", data[8:12])[0]
    header = json.loads(data[12 : 12 + n])
    arrays = {a["name"]: np.frombuffer(data, TYPES[a["type"]], a["length"], a["offset"])
              for a in header["arrays"]}  # fmt: skip
    return header, arrays


def plate(build: Path):
    """How much Klipper's bed mesh lifts the nozzle at x, y and this height. The plate is worked out
    as in core/sim-machine/src/bed.rs."""
    bed = tomllib.loads(build.read_text(encoding="utf-8"))["machine"].get("bed", {})
    mesh = bed.get("mesh")
    if mesh is None:
        return lambda x, y, z: np.zeros_like(x)
    p = np.array(mesh["points"]) * mesh.get("scale", 1.0)

    def cell(v, lo, hi, n):
        f = np.clip((v - lo) / (hi - lo) * (n - 1), 0, n - 1)
        i = np.minimum(f.astype(int), n - 2)
        return i, f - i

    def height(x, y, z):
        c, fx = cell(x, mesh["min"][0], mesh["max"][0], p.shape[1])
        r, fy = cell(y, mesh["min"][1], mesh["max"][1], p.shape[0])
        front = p[r, c] + (p[r, c + 1] - p[r, c]) * fx
        back = p[r + 1, c] + (p[r + 1, c + 1] - p[r + 1, c]) * fx
        share = np.clip((FADE_MM[1] - z) / (FADE_MM[1] - FADE_MM[0]), 0, 1)
        return p.mean() + share * (front + (back - front) * fy - p.mean())

    return height


def live_beads(source: str) -> np.ndarray:
    if not source.isdigit():
        return np.fromfile(source, BEAD)
    page = Page(("127.0.0.1", int(source)))
    page.send({"beads_from": 0, "plate": page.frame["plate"]})
    page.wait(lambda: len(page.beads) // 32 >= page.frame["beads"], 60)
    return np.frombuffer(bytes(page.beads), BEAD)


def lengths(beads):
    return np.linalg.norm(beads["b"].astype(float) - beads["a"], axis=1)


def volume(beads):
    w, h = beads["w"] * 1e-3, beads["h"] * 1e-3
    low = np.minimum(w, h)
    return ((w - low) * low + np.pi / 4 * low**2) * lengths(beads)


def points(beads, off=None):
    """Points along every bead, and which bead each is on."""
    n = np.maximum(1, np.ceil(lengths(beads) / EVERY_MM)).astype(int)
    which = np.repeat(np.arange(len(beads)), n)
    k = np.arange(n.sum()) - np.repeat(np.cumsum(n) - n, n)
    f = ((k + 0.5) / n[which])[:, None]
    a, b = beads["a"][which].astype(float), beads["b"][which].astype(float)
    p = a + (b - a) * f
    if off is not None:
        p[:, 2] -= off(*p.T)
    return p, which


def nearest(p, which, beads, q, q_which, q_beads):
    """For each of `p`: how far the other print's plastic is, and how it differs."""
    scale = np.array([1, 1, UP])
    _, near = cKDTree(q * scale).query(p * scale, workers=-1)
    # To the line of that bead, not to the point taken on it
    bead = q_beads[q_which[near]]
    a, d = bead["a"][:, :2].astype(float), (bead["b"] - bead["a"])[:, :2].astype(float)
    long = np.maximum((d**2).sum(1), 1e-12)
    along = np.clip(((p[:, :2] - a) * d).sum(1) / long, 0, 1)
    off = np.linalg.norm(p[:, :2] - (a + d * along[:, None]), axis=1)
    mine = beads[which]
    width = np.abs(mine["w"].astype(int) - bead["w"]) * 1e-3
    return off, p[:, 2] - q[near][:, 2], width, mine["kind"] == bead["kind"]


def threads(live, quick):
    """Threads start with whatever has seeped out by then, so they're only compared as a whole."""
    n, mm, mm3 = zip(*((len(t), lengths(t).sum(), volume(t).sum())
                       for t in (b[b["kind"] == STRING] for b in (live, quick))))  # fmt: skip
    good = None if n[0] < FEW else bool(abs(mm3[1] / mm3[0] - 1) < SAME_THREADS)
    return "threads", good, (f"{n[0]} live, {n[1]} quick; {mm[0]:.0f} and {mm[1]:.0f} mm; "
                             f"{mm3[0]:.2f} and {mm3[1]:.2f} mm3")  # fmt: skip


def sagging(live, quick, off, lift):
    """How far the lines in the air hang: beads that slope or lie well below others of their layer
    are the ones, and both prints have to hang alike there."""
    slopes = [np.abs(b["b"][:, 2] - b["a"][:, 2]) > SLOPES_MM for b in (live, quick)]
    hung = [b[s & (lengths(b) > 0.3) & (b["kind"] != STRING)] for b, s in zip((live, quick), slopes)]
    if min(map(len, hung)) < FEW:
        return "sagging lines", None, f"too few to compare: {len(hung[0])} live, {len(hung[1])} quick"
    (p, pi), (q, qi) = points(hung[0], off), points(quick[quick["kind"] != STRING])
    p[:, 2] -= lift
    place, height, _, _ = nearest(p, pi, hung[0], q, qi, quick[quick["kind"] != STRING])
    up = np.abs(height[place < SAME_PLACE_MM])
    deep = [np.ptp(np.stack([b["a"][:, 2], b["b"][:, 2]]), axis=0).max() for b in hung]
    return "sagging lines", bool(np.quantile(up, 0.95) < SAME_SAG_MM), (
        f"{len(hung[0])} beads live, {len(hung[1])} quick; their heights differ by {np.median(up):.3f} mm, "
        f"95% {np.quantile(up, .95):.3f}; the steepest drops {deep[0]:.2f} and {deep[1]:.2f} mm")  # fmt: skip


def compare(live, quick, off) -> list[tuple[str, bool | None, str]]:
    laid = [b[(b["kind"] != STRING) & (lengths(b) > 0.3)] for b in (live, quick)]
    # Without Moonraker, `simd` can't know the slicer's types
    if any(not len(b) for b in laid):
        raise SystemExit("No printable lines to compare. For a live capture, request beads_from 0 first.")
    typed = np.isin(live["kind"], FROM_SLICER).any()
    out = []
    v = [volume(b).sum() for b in laid]
    share = v[1] / v[0] - 1
    out.append(("plastic in lines", bool(abs(share) < SAME_VOLUME),
                f"{v[0]:.1f} mm3 live, {v[1]:.1f} quick: {100 * share:+.2f}%"))  # fmt: skip
    (p, pi), (q, qi) = points(laid[0], off), points(laid[1])
    # Klipper's Z = 0 and the plate's aren't quite the same, live
    lift = 0.0
    for _ in range(2):
        more = np.median(nearest(p, pi, laid[0], q, qi, laid[1])[1])
        p[:, 2] -= more
        lift += more
    for name, args in [("live, found in quick", (p, pi, laid[0], q, qi, laid[1])),
                       ("quick, found in live", (q, qi, laid[1], p, pi, laid[0]))]:  # fmt: skip
        place, height, width, kind = nearest(*args)
        near = np.mean(place <= SAME_PLACE_MM)
        out.append((name, bool(near >= SHARE), f"{100 * near:.2f}% within {SAME_PLACE_MM} mm; "
                    f"median {np.median(place):.4f}, 99% {np.quantile(place, .99):.3f} mm"))  # fmt: skip
        same = np.mean(width <= SAME_WIDTH_MM)
        out.append(("  its width", bool(same >= SHARE - 0.04), f"{100 * same:.2f}% within {SAME_WIDTH_MM} mm; "
                    f"median {np.median(width):.4f}, 99% {np.quantile(width, .99):.3f} mm"))  # fmt: skip
        up = np.abs(height)
        out.append(("  its height", bool(np.quantile(up, 0.99) < 0.03),
                    f"median {np.median(up):.4f}, 99% {np.quantile(up, .99):.3f} mm"))  # fmt: skip
        if not typed:
            out.append(("  its type", None, "the live beads have no types: it ran without Moonraker"))
            continue
        out.append(("  its type", bool(np.mean(kind) >= SHARE - 0.04), f"{100 * np.mean(kind):.2f}% the same"))
    out += [threads(live, quick), sagging(live, quick, off, lift)]
    out.append(("Z of the whole print", bool(abs(lift) < 0.03), f"live is {lift:+.4f} mm higher"))
    return out


def identical(paths: list[str]) -> int:
    (_, one), (_, other) = (load(Path(p)) for p in paths)
    good = set(one) == set(other) and len(one["beads"]) > 0
    for name in one:
        same = name in other and one[name].tobytes() == other[name].tobytes()
        good &= same
        digest = hashlib.sha256(one[name].tobytes()).hexdigest()[:12]
        print(f"{'PASS' if same else 'FAIL'}  {name:10} {len(one[name])} items, {digest}")
    return 0 if good else 1


def main() -> int:
    if sys.argv[1] == "--identical":
        return identical(sys.argv[2:4])
    live = live_beads(sys.argv[1])
    header, arrays = load(Path(sys.argv[2]))
    quick = arrays["beads"]
    print(f"{len(live)} beads live, {len(quick)} quick, {len(header['layers'])} layers")
    results = compare(live, quick, plate(Path(sys.argv[3])))
    for name, good, words in results:
        print(f"{'----' if good is None else 'PASS' if good else 'FAIL'}  {name:22} {words}")
    return 0 if all(good is not False for _, good, _ in results) else 1


if __name__ == "__main__":
    sys.exit(main())
