"""Plays the user: sends G-code to Klipper over its API socket and checks what comes back.

Tests, in order as named on the command line:
  ready         both boards connect
  steppers      each motor moves by itself, X and Y home
  home          Z homes: motors on the Octopus, Tap on the EBB
  probe         20 probes, compared with each other and with the machine's true trigger height
  stall         10 probes while the simulator is stopped for 0.2 s, again and again. Fails
                if Klipper isn't reading simulated time
  restart       restarts Klipper in three ways, one of them a crash, and homes after each
  busy:MS       homes, levels, moves and probes while Klipper's main thread is held up for MS
                milliseconds of real time, four times in a row, every second
  load:MINUTES  6 busy processes, with moves, probes and heaters on all the while
  page          the browser's state on port 28200. Needs the real machine

Every test that probes fails if a height is off.
$MACHINE is "stub" for the bare stand-in, or "real" for sim-machine.
"""
import json
import math
import os
import re
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time

from page import Page, TrueHeights

REAL = os.environ.get("MACHINE") == "real"

BAD = re.compile(
    r"Timer too close|Communication timeout|Lost communication|MCU '.*' shutdown"
    r"|Rescheduled timer in the past|Missed scheduling|Unable to connect|Traceback"
    r"|Got error -?\d+ in (?:read|write)"
)


class Klipper:
    def __init__(self, path="/tmp/klippy.sock"):
        deadline = time.time() + 30
        while True:
            self.sock = socket.socket(socket.AF_UNIX)
            try:
                self.sock.connect(path)
                break
            except OSError:
                if time.time() > deadline:
                    raise SystemExit("Klipper didn't open its socket; see klippy.out")
                time.sleep(0.2)
        self.buffer = b""
        self.lines = []
        self.id = 0

    def ask(self, method, timeout=60.0, **params):
        self.id += 1
        wanted = self.id
        request = {"id": wanted, "method": method, "params": params}
        self.sock.sendall(json.dumps(request).encode() + b"\x03")
        deadline = time.time() + timeout
        while True:
            for message in self.receive(deadline - time.time()):
                if message.get("id") == wanted:
                    if "error" in message:
                        raise RuntimeError(f"{method}: {message['error']['message']}")
                    return message["result"]
                if "response" in message.get("params", {}):
                    self.lines.append(message["params"]["response"])
            if time.time() > deadline:
                raise RuntimeError(f"{method}: no answer in {timeout} s")

    def receive(self, timeout):
        self.sock.settimeout(max(timeout, 0.01))
        try:
            data = self.sock.recv(65536)
        except socket.timeout:
            return []
        if not data:
            raise RuntimeError("Klipper closed its socket")
        *messages, self.buffer = (self.buffer + data).split(b"\x03")
        return [json.loads(m) for m in messages]

    def gcode(self, script, timeout=120.0):
        """Runs G-code and returns what Klipper printed."""
        self.lines = []
        self.ask("gcode/script", timeout, script=script)
        return self.lines

    def status(self, **objects):
        return self.ask("objects/query", objects=objects)["status"]


def wait_ready(k):
    deadline = time.time() + 60
    while True:
        info = k.ask("info")
        if info["state"] == "ready":
            break
        if info["state"] in ("error", "shutdown") or time.time() > deadline:
            raise RuntimeError(f"{info['state']}: {info['state_message']}")
        time.sleep(0.25)
    k.ask("gcode/subscribe_output", response_template={})
    return time.time()


def ready(k):
    status = k.status(**{"mcu": None, "mcu EBBCan": None})
    for name, mcu in status.items():
        print(f"  {name}: {mcu['mcu_version']}, {mcu['mcu_constants']['MCU']}")
    time.sleep(2)
    for sensor in ("octopus", "ebb"):
        t = k.status(**{f"temperature_sensor {sensor}": None})
        print(f"  {sensor} chip: {t[f'temperature_sensor {sensor}']['temperature']} C")


def steppers(k):
    for name in ("stepper_x", "stepper_y", "stepper_z", "stepper_z1", "stepper_z2",
                 "stepper_z3", "extruder"):
        k.gcode(f"STEPPER_BUZZ STEPPER={name}")
    k.gcode("G28 X\nG28 Y")
    print("  every motor buzzed; X and Y homed")


def home(k):
    if "xy" not in k.status(toolhead=["homed_axes"])["toolhead"]["homed_axes"]:
        k.gcode("G28 X\nG28 Y")
    k.gcode("G28 Z")
    position = k.status(toolhead=None)["toolhead"]
    print(f"  homed {position['homed_axes']}, position {position['position'][:3]}")


def taps():
    """True heights where the stub's Tap closed, from its log."""
    with open("/out/simd.log") as f:
        return [float(m[1]) for m in re.finditer(r"tap closed at t=\S+ z=(\S+)", f.read())]


PASS_MM = 0.002
# Homing lands somewhere within one microstep, and every later height is off by that much. The
# stand-in's trigger height is chosen so it's small. sim-machine's depends on where it started.
TRUTH_MM = 0.0026 if REAL else PASS_MM  # Z's microstep is 0.0025


def probe(k, samples=20, quiet=False):
    """Returns Klipper's heights, and how far each is from the true one. Fails if they're off;
    `quiet` only prints less."""
    samples = int(samples)
    k.gcode("M400")  # an earlier touch may still be ending
    truth = TrueHeights(Page()) if REAL else None
    before = 0 if REAL else len(taps())
    k.gcode("G90\nG0 Z5 F600\nG0 X165 Y165 F6000\nM400")
    lines = k.gcode(f"PROBE_ACCURACY SAMPLES={samples}", timeout=300)
    # Klipper says where the nozzle would meet the bed. Tap triggers `z_offset` from there.
    offset = k.status(configfile=["settings"])["configfile"]["settings"]["probe"]["z_offset"]
    heights = [float(m[1]) + offset for line in lines if (m := re.search(r" bed will contact at z=(\S+)", line))]
    if len(heights) != samples:
        raise RuntimeError(f"{len(heights)} probes of {samples}: {lines}")
    spread = max(heights) - min(heights)
    if REAL:
        k.gcode("M400")
        true = truth.expected(k.status(toolhead=None)["toolhead"]["position"][2])
        truth.page.sock.close()
    else:
        true = taps()[before:]
    if len(true) != samples:
        raise RuntimeError(f"Tap closed {len(true)} times for {samples} probes")
    errors = [abs(h - t) for h, t in zip(heights, true)]
    if not quiet:
        print(f"  Klipper's: {' '.join(f'{h:.4f}' for h in heights)}")
        print(f"  true:      {' '.join(f'{h:.4f}' for h in true)}")
        print(f"  Klipper's heights spread {spread:.6f} mm, standard deviation "
              f"{statistics.pstdev(heights):.6f} mm; at most {max(errors):.6f} mm from the truth")
    if spread > PASS_MM or max(errors) > TRUTH_MM:
        raise RuntimeError(f"wrong heights: {samples} probes spread {spread:.6f} mm (at most {PASS_MM}), "
                           f"up to {max(errors):.6f} mm from the truth (at most {TRUTH_MM})")
    return heights, errors


def page(k):
    """What a browser gets, while the toolhead moves and lays plastic in the air."""
    page = Page()
    page.send({"beads_from": 0})
    k.gcode("G28\nG90\nM83\nG0 Z10 F600\nSET_HEATER_TEMPERATURE HEATER=extruder TARGET=245\n"
            "TEMPERATURE_WAIT SENSOR=extruder MINIMUM=240", timeout=300)
    k.gcode("\n".join(f"G1 X{100 + 60 * (i % 2)} Y{100 + i} E2 F6000" for i in range(60)) + "\nM400")
    frame = page.later()
    laid = len(page.beads) // 32
    print(f"  {page.frames} frames and {laid} beads; sensors {frame['temps']}")
    # A second page gets the same beads, and the past
    late = Page()
    late.send({"beads_from": 0})
    late.send({"frames_from": frame["t"] - 20})
    late.wait(lambda: late.history is not None and late.frame["beads"] == len(late.beads) // 32)
    times = [f["t"] for f in late.history]
    # A hot nozzle goes on seeping, so either may have a bead more by now
    both = min(len(page.beads), len(late.beads)) // 32
    checks = {
        "no gaps, repeats or uncounted beads": not page.problems and not late.problems,
        "beads arrived": laid > 30,
        "the second page got the same": both >= laid and late.beads[:32 * both] == page.beads[:32 * both],
        "20 s of history in order": len(times) > 600 and times == sorted(set(times)),
        "a bad command is refused with a reason": page.command("load_filament", tool=0) is not None,
        "a device takes a command": page.command("device", name="knob", command={"turn": 1}) is None,
        "another site is refused": Page(origin="http://site.example").status == 403,
        "this PC's page isn't": Page(origin="http://127.0.0.1:18102").status == 101,
    }
    for what, passed in checks.items():
        print(f"  {'ok' if passed else 'WRONG'}: {what}")
    k.gcode("M104 S0")
    if not all(checks.values()):
        raise RuntimeError(f"the page's state is wrong {page.problems + late.problems}")


def simd_pid():
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                with open(f"/proc/{name}/comm") as f:
                    if f.read().strip() == "simd":
                        return int(name)
            except OSError:
                pass
    raise RuntimeError("simd isn't running")


def stall(k):
    pid, stop, stalls = simd_pid(), threading.Event(), []

    def freeze():
        while not stop.wait(0.37):
            os.kill(pid, signal.SIGSTOP)
            time.sleep(0.2)
            os.kill(pid, signal.SIGCONT)
            stalls.append(1)

    thread = threading.Thread(target=freeze)
    thread.start()
    try:
        heights, errors = probe(k, samples=10, quiet=True)
    finally:
        stop.set()
        thread.join()
    print(f"  {len(stalls)} stalls of 0.2 s; probes from {min(heights):.4f} to {max(heights):.4f}, "
          f"at most {max(errors):.6f} mm from the truth")


def busy(k, ms=150):
    """While homing, Klipper plans only 0.1 s ahead, so a slow main thread sends steps too late
    unless simulated time waits for it."""
    # At rest: a real Klipper that sleeps while something moves also sends the next steps too late
    slept = float(re.search(r"slept (\S+) s", " ".join(k.gcode("M400\nDW_SLEEP S=0.5")))[1])
    if not 0.5 <= slept < 0.51:
        raise RuntimeError(f"time.sleep(0.5) took {slept} s of simulated time")
    k.gcode(f"DW_BUSY MS={ms} COUNT=100000")
    try:
        for what, script in {
            "homed": "G28",
            "leveled": "QUAD_GANTRY_LEVEL\nG28 Z",
            "printed": "\n".join(["G90", "M83", "G0 Z5 F600"] + [
                f"G1 X{120 + 40 * math.cos(i / 9):.3f} Y{120 + 40 * math.sin(i / 9):.3f} F9000"
                for i in range(600)]) + "\nM400",
        }.items():
            k.gcode(script, timeout=1200)
            print(f"  {what}", end="", flush=True)
        heights, errors = probe(k, samples=5, quiet=True)
    finally:
        print()
        k.gcode("DW_BUSY COUNT=0")
    print(f"  main thread held up 4 x {ms:.0f} ms every second; probes from {min(heights):.4f} to "
          f"{max(heights):.4f}, at most {max(errors):.6f} mm from the truth")


def restart(k):
    """Klipper restarts in all three ways, and simulated time follows the new one each time."""
    def kill():
        pid = next(int(p) for p in os.listdir("/proc") if p.isdigit()
                   and b"klippy.py" in open(f"/proc/{p}/cmdline", "rb").read())
        command = open(f"/proc/{pid}/cmdline", "rb").read().split(b"\0")[:-1]
        env = dict(e.split(b"=", 1) for e in open(f"/proc/{pid}/environ", "rb").read().split(b"\0") if e)
        os.kill(pid, signal.SIGKILL)
        time.sleep(1)
        subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL)

    for name, how in {"FIRMWARE_RESTART": None, "RESTART": None, "killed and started": kill}.items():
        try:
            how() if how else k.gcode(name, timeout=20)
        except (RuntimeError, OSError):
            pass  # it closes its socket
        for _ in range(10):
            time.sleep(3)
            try:
                k.__dict__.update(Klipper().__dict__)
                wait_ready(k)
                break
            except OSError:
                pass  # the old Klipper, still busy ending, never took this connection
        k.gcode("G28", timeout=300)
        _, errors = probe(k, samples=3, quiet=True)
        print(f"  {name}: ready again, homed, at most {max(errors):.6f} mm from the truth", flush=True)


def load(k, minutes):
    print(f"  {minutes} minutes with 6 busy processes")
    stress = subprocess.Popen(["stress", "--cpu", "6"], stdout=subprocess.DEVNULL)
    start = time.time()
    rounds, everything, errors = 0, [], []
    try:
        k.gcode("M140 S60\nM104 S150")
        while time.time() - start < minutes * 60:
            # Home, fast diagonal moves, small segments, then probes
            moves = ["G28", "G90", "G0 Z10 F600"]
            for i in range(40):
                moves.append(f"G1 X{40 + 240 * (i % 2)} Y{40 + 6 * i} E{0.5 * (i % 2)} F18000")
            for i in range(200):
                moves.append(f"G1 X{100 + (i % 20) * 0.5} Y{100 + i * 0.2:.2f} F12000")
            k.gcode("\n".join(moves) + "\nM400", timeout=300)
            heights, wrong = probe(k, samples=5, quiet=True)
            everything += heights
            errors += wrong
            rounds += 1
    finally:
        stress.terminate()
    print(f"  {rounds} rounds, each homing X, Y and Z; {len(everything)} probes from {min(everything):.4f} to "
          f"{max(everything):.4f}, at most {max(errors):.6f} mm from the truth")
    heat = k.status(extruder=None, heater_bed=None)
    print(f"  extruder {heat['extruder']['temperature']} C, bed {heat['heater_bed']['temperature']} C")
    k.gcode("M104 S0\nM140 S0")


TESTS = ("ready", "steppers", "home", "probe", "stall", "busy", "restart", "load", "page")


def main():
    k = Klipper()
    problem = None
    try:
        wait_ready(k)
        for name in sys.argv[1:]:
            print(f"{name}:", flush=True)
            name, _, value = name.partition(":")
            if name not in TESTS:
                raise RuntimeError(f"no such test; there are {', '.join(TESTS)}")
            args = [float(value)] if value else []
            globals()[name](k, *args)
            sys.stdout.flush()
    except RuntimeError as e:
        problem = e
    time.sleep(1)
    with open("/out/klippy.log") as f:
        for line in f:
            if BAD.search(line):
                problem = problem or "see the lines above"
                print(f"klippy.log: {line.rstrip()}")
    print(f"FAILED: {problem}" if problem else "PASSED")
    return 1 if problem else 0


if __name__ == "__main__":
    sys.exit(main())
