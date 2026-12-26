"""Compares Klipper's trigger times (TRACE=1) with the stub machine's. Usage: <log folder>"""
import re
import sys
from pathlib import Path

folder = Path(sys.argv[1])
stub = (folder / "simd.log").read_text()
closed = [float(t) for t in re.findall(r"tap closed at t=(\S+)", stub)]
seen = [float(t) for t in re.findall(r"tap seen (\S+) us", stub)]
trace = re.findall(r"dw_trace: trigger at (\S+) start (-?\d+) trig (-?\d+) halt (-?\d+) cmd (\S+)",
                   (folder / "klippy.log").read_text())
print("true close   seen after   Klipper after   error us   steps start-trig  trig-halt  cmd")
for t, s, k in zip(closed, seen, trace):
    after = (float(k[0]) - t) * 1e6
    print(f"{t:10.6f} {s:9.1f} us {after:12.1f} us {after - s:10.1f} "
          f"{int(k[1]) - int(k[2]):12d} {int(k[2]) - int(k[3]):10d}  {k[4]}")
