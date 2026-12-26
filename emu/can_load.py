"""Measure how busy the CAN bus of a printer with an EMU is, at 1,000,000 bits a second.

    uv run --no-project python emu/can_load.py "10 lanes, printing" [--seconds 30]

The result goes to local/results/. Everything is per simulated second, which on a busy PC takes
longer than a real one. simd's frames say which simulated time each moment was.

Klipper's host and every board's firmware are the real ones, so their messages are what a real bus
would carry. This counts each frame's bits on the wire: header, data, checksum, the stuffed bits
its content needs, and the gap after it. A real bus also resends damaged frames; none are here.
"""

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "host"))
from printer import Printer, designs  # noqa: E402

BITRATE = 1_000_000
# Runs in the host's container, which is on the bus and shares simd's network. state.py goes first.
CAPTURE = r"""
import socket, struct, sys, time, json, collections, bisect
seconds, port = float(sys.argv[1]), int(sys.argv[2])
state = State(port, ("machine", "t")); state.start(); time.sleep(1)
s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET); s.settimeout(0.5)
s.connect("/run/dw/can0"); s.send(b"DWCAN001" + bytes(4))  # see core/sim-boards/src/can_bus.rs
if s.recv(64) != b"DWCAN001": sys.exit("simd's CAN bus is from another version")
frames, end = [], time.time() + seconds
while time.time() < end:
    try: data = s.recv(16)
    except socket.timeout: continue
    frames.append((time.time(), data))
time.sleep(0.2)
if state.problem or len(state.frames) < 2: sys.exit(f"no simulated time from simd: {state.problem}")
real, sim = [r for r, _ in state.frames], [f["t"] for _, f in state.frames]
def simulated(t):
    i = min(max(bisect.bisect_right(real, t), 1), len(real) - 1)
    part = min(max((t - real[i - 1]) / max(real[i] - real[i - 1], 1e-6), 0), 1)
    return sim[i - 1] + part * (sim[i] - sim[i - 1])
start = simulated(end - seconds)
passed = simulated(end) - start
def bits(frame):
    ident, n = struct.unpack("=IB", frame[:5])
    ident &= 0x7ff
    word = [0] + [ident >> i & 1 for i in range(10, -1, -1)] + [0, 0, 0] + [n >> i & 1 for i in (3, 2, 1, 0)]
    for b in frame[8:8 + n]: word += [b >> i & 1 for i in range(7, -1, -1)]
    crc = 0
    for bit in word:
        top = bit ^ (crc >> 14 & 1); crc = (crc << 1) & 0x7fff
        if top: crc ^= 0x4599
    word += [crc >> i & 1 for i in range(14, -1, -1)]
    stuffed, run, last = 0, 0, None
    for bit in word:
        run = run + 1 if bit == last else 1; last = bit
        if run == 5: stuffed += 1; last, run = 1 - bit, 1
    return len(word) + stuffed + 13
window, by_id, total = collections.Counter(), collections.Counter(), 0
for t, f in frames:
    b = bits(f); total += b
    window[int((simulated(t) - start) / 0.1)] += b
    by_id[struct.unpack("=I", f[:4])[0] & 0x7ff] += b
worst = sorted(window[i] for i in range(max(1, int(passed / 0.1))))
print(json.dumps({"seconds": passed, "real_seconds": seconds, "from_s": start, "frames": len(frames), "bits": total,
    "peak_100ms": worst[-1] if worst else 0, "p99_100ms": worst[int(len(worst) * .99)] if worst else 0,
    "from_host": sum(v for k, v in by_id.items() if k % 2 == 0), "ids": len(by_id)}))
"""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("doing", help="what the printer is doing, for the result's file")
    parser.add_argument("--seconds", type=float, default=30, help="real ones")
    parser.add_argument("--host", default=Printer.load(designs()[0]).container("host"))
    parser.add_argument("--port", type=int, default=28200, help="simd's, inside the container")
    args = parser.parse_args()
    code = (HERE / "state.py").read_text(encoding="utf-8") + CAPTURE
    run = subprocess.run(["docker", "exec", "-i", args.host, "python3", "-c", code, str(args.seconds),
                          str(args.port)], capture_output=True, text=True)  # fmt: skip
    if run.returncode:
        print(run.stderr.strip()[-600:], file=sys.stderr)
        return 1
    r = json.loads(run.stdout)
    mean = r["bits"] / r["seconds"] / BITRATE
    out = HERE.parent / "local/results" / time.strftime("%Y%m%d-%H%M%S-can", time.gmtime())
    out.mkdir(parents=True)
    result = {"doing": args.doing, "mean": round(mean, 4), "peak": r["peak_100ms"] / BITRATE * 10, **r}
    (out / "result.json").write_text(json.dumps(result, indent=1), encoding="utf-8")
    print(f"{r['seconds']:.1f} s simulated in {args.seconds:.0f} s: {out}")
    print(f"{r['frames'] / r['seconds']:.0f} frames a second from {r['ids']} ids, "
          f"{r['from_host'] / max(1, r['bits']):.0%} of the bits from the host")
    print(f"mean {mean:.1%} of the bus, busiest tenth of a second {r['peak_100ms'] / 1e5:.1%}, "
          f"99 in 100 under {r['p99_100ms'] / 1e5:.1%}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
