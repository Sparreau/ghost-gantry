"""Run a printer's config and a print on the simulator, and report pass or fail.

    uv run --no-project python tests/run_test.py voron-24
    uv run --no-project python tests/run_test.py voron-24 --gcode FILE --keep

Steps: batch check, start, Klipper ready, config, home, level, probe, print, log (Klipper's), machine
(what the simulated printer itself says went wrong, such as grinding the filament). The first failure
stops the run, except that both logs are always read for the reasons. A run that breaks something on
purpose names what it expects: `--expect "ran into something" --expect "lost steps"`. Exit code 0
means every step ran and passed. With no file it prints the test cube (`make_cube.py`), at
temperatures for the filament that's loaded. If the printer is printing or paused, or was started
from another folder, nothing runs without `--replace`; exit code 2.

Results go to `local/results/<time>-<printer>/`: klippy.log, moonraker.log, simd.log and
result.json. Two printers can be tested at the same time.
"""

import argparse
import datetime
import json
import re
import sys
import time
from collections.abc import Iterable
from pathlib import Path

import batch_check

sys.path.insert(0, str(batch_check.ROOT / "host"))
import prepare  # noqa: E402
import sim  # noqa: E402
from make_cube import make_cube  # noqa: E402
from printer import Printer, names  # noqa: E402

# What a healthy run never logs. The config that Klipper copies into its log is left out first.
LOG_BAD = re.compile(
    r"Traceback|^!! |Unknown command|[Tt]imer too close|Lost communication|Unhandled exception"
    r"|Rescheduled timer in the past|Transition to shutdown|MCU '[^']+' shutdown|MCU error"
    r"|No trigger on|Endstop .* still triggered|Error evaluating|exceeds? (samples_tolerance|maximum)|not heating"
    r"|Unable to (open|connect|read|obtain)|Communication timeout|Missed scheduling"
    r"|Move out of range|Stepper too far in past|ADC out of range|Internal error"
)
LOG_CONFIG = re.compile(r"^===== Config file =====$.*?^=======================$", re.M | re.S)
# Klipper also answers on /tmp/printer. Nobody reads it here, so once it's full Klipper logs this,
# one time, and stops using it. Nothing else may be skipped.
LOG_UNREAD = re.compile(
    r"^Write g-code response\nTraceback .*\n(?:  .*\n)+BlockingIOError: .*\n", re.M
)
# The machine's own events, such as "simd: at 386.710 s the extruder is grinding the filament".
MACHINE_EVENT = re.compile(r"simd: at [\d.]+ s (.+)")
# What else simd writes in a healthy run. Any other line fails the run, so that nothing new goes unseen.
SIMD_FINE = re.compile(
    r"simd: (SIM \S+ is running$|[\d.]+ s simulated, |line types: |Klipper left \d+ bytes unread"
    r"|lost a page: |a page (has gone|sent something)|Klipper has been busy for|Klipper is done, after)"
    r"|stub: "  # the stand-in machine, `simd --stub-machine`, on each touch
)


class Failed(Exception):
    pass


def machine_reasons(log: str, expected: Iterable[str] = ()) -> list[str]:
    """Lines of simd.log that explain a failure, each kind once, and expected events that never came."""
    reasons: dict[str, list[str]] = {}
    lines = [line.strip() for line in log.splitlines() if line.strip()]
    events = [found[1] for line in lines if (found := MACHINE_EVENT.match(line))]
    for line in lines:
        event = MACHINE_EVENT.match(line)
        if SIMD_FINE.match(line) or (event and any(text in event[1] for text in expected)):
            continue
        reasons.setdefault(event[1] if event else re.sub(r"[\d.]+", "#", line), []).append(line)
    found = [f"{first[:300]}{f' ({1 + len(more)} times)' if more else ''}"
             for first, *more in reasons.values()]  # fmt: skip
    if not any(line.endswith(" is running") for line in lines):
        found.insert(0, "simd never said that it's running")
    waits = [line for line in lines if "Klipper has been busy for" in line or "Klipper is done" in line]
    if waits and "Klipper is done" not in waits[-1]:
        found.append(f"a hang: {waits[-1]}, and it never went on")
    found += [f"expected, but the machine never reported it: {text}"
              for text in expected if not any(text in event for event in events)]  # fmt: skip
    return found


def log_reasons(log: str) -> list[str]:
    """Lines of klippy.log that explain a failure, each kind once."""
    reasons, seen = [], set()
    log = LOG_UNREAD.sub("", LOG_CONFIG.sub("", log), count=1)
    for line in log.splitlines():
        key = re.sub(r"[\d.]+", "#", line)
        # Klipper retries every 5 s while a board starts. That's only a reason if it never came.
        waiting = re.match(r"mcu '([^']+)': Unable to open", line)
        if waiting and f"Loaded MCU '{waiting.group(1)}'" in log:
            continue
        if LOG_BAD.search(line) and key not in seen:
            seen.add(key)
            reasons.append(line.strip()[:300])
    return reasons


def log_notes(log: str) -> str:
    """Things that don't fail a run but say how healthy it was."""
    notes = [f"{log.count('Probe samples exceed tolerance. Retrying')} probe retries"]
    stats = [line for line in log.splitlines() if line.startswith("Stats ")]
    for board in re.split(r" (?=\S+: mcu_awake=)", stats[-1] if stats else "")[1:]:
        value = dict(re.findall(r"(\w+)=(-?[\d.]+)", board))
        notes.append(f"{board.partition(':')[0]} resent {value['bytes_retransmit']} of "
                     f"{value['bytes_write']} bytes, clock seen as {value['freq']} Hz")  # fmt: skip
    return "; ".join(notes)


def check_config(api: sim.Moonraker, prepared: Path) -> str:
    """Klipper must be running the prepared config, with every override in effect."""
    status = api.objects("configfile")["configfile"]
    running = status["config"]
    for section, option in overridden(prepared):
        wanted = prepare.parse((prepared / "config" / "printer.cfg").read_text("utf-8"))
        value = running.get(section, {}).get(option)
        if value != wanted.get(section, option):
            raise Failed(f"override not in effect: [{section}] {option} is {value!r}")
    notes = [w["message"] for w in status.get("warnings", [])]
    return "; ".join([f"{len(running)} sections"] + [f"warning: {n}" for n in notes])


def overridden(prepared: Path) -> list[tuple[str, str]]:
    text = (prepared / "config" / "printer.cfg").read_text("utf-8")
    start, _, rest = text.partition("# ----- Simulator overrides start")
    block = rest.partition(prepare.END)[0]
    config = prepare.parse(block.partition("\n")[2])
    return [(s, o) for s in config.sections() for o in config.options(s)]


def boards(api: sim.Moonraker) -> str:
    names = [n for n in api.call("GET", "/printer/objects/list")["objects"]
             if n == "mcu" or n.startswith("mcu ")]  # fmt: skip
    status = api.objects(*names)
    return ", ".join(f"{n} {status[n].get('mcu_version', '?')}" for n in names)


def home(api: sim.Moonraker, timeout: float) -> str:
    api.gcode("G28", timeout)
    head = api.objects("toolhead")["toolhead"]
    if sorted(head["homed_axes"]) != ["x", "y", "z"]:
        raise Failed(f"only these axes are homed: '{head['homed_axes']}'")
    return "at X{:.2f} Y{:.2f} Z{:.2f}".format(*head["position"][:3])


def level(api: sim.Moonraker, timeout: float) -> str:
    api.gcode("QUAD_GANTRY_LEVEL", timeout)
    if not api.objects("quad_gantry_level")["quad_gantry_level"]["applied"]:
        raise Failed("QUAD_GANTRY_LEVEL finished, but Klipper says the gantry isn't level")
    api.gcode("G28 Z", timeout)
    return "gantry leveled, Z homed again"


def probe(api: sim.Moonraker, timeout: float, samples: int, limit: float) -> str:
    before = time.time()
    api.gcode(f"PROBE_ACCURACY SAMPLES={samples}", timeout)
    store = api.call("GET", "/server/gcode_store?count=200")["gcode_store"]
    for entry in reversed(store):
        found = re.search(r"probe accuracy results:.*?range (-?[\d.]+)", entry["message"])
        if found and entry["time"] > before - 5:
            spread = float(found.group(1))
            if spread > limit:
                raise Failed(f"{samples} probes spread over {spread} mm; the limit is {limit} mm")
            return f"{samples} probes within {spread} mm"
    raise Failed("Klipper gave no probe accuracy result")


def print_file(api: sim.Moonraker, name: str, data: bytes, timeout: float) -> str:
    """Upload and start a file the way OrcaSlicer does, then wait for the end."""
    reply = api.upload(name, data, start=True)
    if not reply.get("print_started"):
        raise Failed(f"Moonraker took the file but didn't start it: {reply}")
    begin, shown = time.monotonic(), 0.0
    while True:
        status = api.objects("print_stats", "virtual_sdcard", "webhooks")
        job, hooks = status["print_stats"], status["webhooks"]
        elapsed = time.monotonic() - begin
        if hooks["state"] != "ready":
            raise Failed(f"Klipper is '{hooks['state']}': {hooks['state_message'].strip()}")
        if job["state"] == "complete":
            return (f"complete in {job['total_duration']:.0f} s, "
                    f"{job['filament_used']:.0f} mm of filament")  # fmt: skip
        # Klipper shows 'standby' for a moment between taking a file and starting it.
        if job["state"] != "printing" and not (job["state"] == "standby" and elapsed < 30):
            raise Failed(f"the print ended as '{job['state']}' {job['message']}".strip())
        if elapsed > timeout:
            raise Failed(f"not finished after {timeout:.0f} s")
        if elapsed - shown >= 60:
            shown = elapsed
            print(f"      {elapsed / 60:.0f} min: {status['virtual_sdcard']['progress']:.0%}",
                  flush=True)  # fmt: skip
        time.sleep(1)


class Run:
    """Runs steps in order, remembers the results, and stops at the first failure."""

    def __init__(self):
        self.steps: list[dict] = []
        self.failed = False

    def step(self, name: str, action) -> None:
        if self.failed:
            self.add(name, "SKIP", "an earlier step failed")
            return
        try:
            self.add(name, "PASS", action() or "")
        except (Failed, sim.SimError, prepare.PrepareError, OSError) as e:
            self.add(name, "FAIL", str(e))

    def add(self, name: str, result: str, detail: str) -> None:
        self.failed |= result == "FAIL"
        self.steps.append({"step": name, "result": result, "detail": detail})
        lines = detail.splitlines() or [""]
        print(f"{result}  {name:<8} {lines[0]}", flush=True)
        for line in lines[1:]:
            print(f"      {line}", flush=True)


def collect_logs(stack: sim.Stack, folder: Path) -> str:
    """Save the logs and return klippy.log."""
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "simd.log").write_bytes(sim.container_output(stack.printer.container("simd")))
    logs = stack.files(f"{sim.DATA}/logs")
    for name, data in logs.items():
        if name.startswith(("klippy.log", "moonraker.log")):
            (folder / name.replace("/", "_")).write_bytes(data)
    return logs.get("klippy.log", b"").decode(errors="replace")


def read_log(stack: sim.Stack, folder: Path) -> str:
    log = collect_logs(stack, folder)
    reasons = log_reasons(log)
    if reasons:
        raise Failed("\n".join(["klippy.log has:", *reasons[:15], log_notes(log)]))
    return f"nothing wrong in klippy.log; {log_notes(log)}"


def read_machine_log(folder: Path, expected: list[str]) -> str:
    log = (folder / "simd.log").read_text("utf-8", errors="replace")
    if reasons := machine_reasons(log, expected):
        raise Failed("\n".join(["simd.log has:", *reasons[:15]]))
    waits = log.count("Klipper has been busy for")
    notes = [f"as expected: {text}" for text in expected]
    notes += [f"time waited for a busy Klipper {waits} times"] if waits else []
    return "; ".join(["nothing else went wrong" if expected else "nothing went wrong", *notes])


def read_logs(run: "Run", stack: sim.Stack, folder: Path, expected: list[str]) -> None:
    """Read both, even after a failure: they usually hold the reason."""
    for name, read in (("log", lambda: read_log(stack, folder)),
                       ("machine", lambda: read_machine_log(folder, expected))):  # fmt: skip
        failed, run.failed = run.failed, False
        run.step(name, read)
        run.failed |= failed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", choices=names())
    parser.add_argument("--gcode", type=Path, help="default: the test cube")
    parser.add_argument("--cube-height", type=float, default=20, help="mm; lower is quicker")
    parser.add_argument("--cube-size", type=float, default=20,
                        help="mm; 40 wide and 30 tall prints for about an hour")  # fmt: skip
    parser.add_argument("--nozzle", type=int, help="C, for the test cube; default: right for the "
                        "loaded filament")  # fmt: skip
    parser.add_argument("--bed", type=int, help="C, the same; 60 saves minutes of heating")
    parser.add_argument("--probes", type=int, default=20)
    parser.add_argument("--probe-limit", type=float, default=0.035,
                        help="mm between extremes; the first touch alone is 0.014 off")
    parser.add_argument("--ready-timeout", type=float, default=120)
    parser.add_argument("--move-timeout", type=float, default=900, help="for each of home, level")
    parser.add_argument("--print-timeout", type=float, default=4 * 3600)
    parser.add_argument("--expect", action="append", default=[], metavar="TEXT",
                        help="something the machine must report, and that's no failure then")  # fmt: skip
    parser.add_argument("--no-batch", action="store_true", help="skip the batch check first")
    parser.add_argument("--keep", action="store_true", help="leave the simulator running")
    parser.add_argument("--replace", action="store_true", help=sim.REPLACE)
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")

    now = datetime.datetime.now(datetime.timezone.utc)
    folder = batch_check.ROOT / "local" / "results" / f"{now:%Y%m%d-%H%M%S}-{args.printer}"
    name = args.gcode.name if args.gcode else "test-cube.gcode"
    printer = Printer.load(args.printer)
    if printer.design:
        parser.error(f"{printer.sim_name} is a design, with tests of its own: emu/README.md")
    data = args.gcode.read_bytes() if args.gcode else make_cube(
        args.cube_size, args.cube_height, material=printer.material, nozzle=args.nozzle,
        bed=args.bed).encode()  # fmt: skip
    stack, run, info = sim.Stack(printer), Run(), {}
    api = sim.Moonraker(printer.moonraker_url)
    try:
        stack.check_free(args.replace)
    except sim.SimError as e:
        print(e, file=sys.stderr)
        return 2

    def start() -> str:
        info.update(prepare.prepare(args.printer))
        stack.up(Path(info["folder"]), "simd", args.replace)
        return f"{info['sim_name']}, config {info['config_sha256'][:10]}"

    def ready() -> str:
        api.wait_ready(args.ready_timeout)
        return boards(api)

    def batch() -> str:
        image = batch_check.build(printer)
        out = batch_check.ROOT / "local" / "run" / f"{args.printer}-batch"
        prepare.prepare(args.printer, out=out)
        reasons = batch_check.batch(printer, image, out, data)
        if reasons:
            raise Failed("\n".join(reasons[:15]))
        return f"config and {name}, without boards"

    try:
        if not args.no_batch:
            run.step("batch", batch)
        run.step("start", start)
        started = not run.failed
        run.step("ready", ready)
        run.step("config", lambda: check_config(api, Path(info["folder"])))
        run.step("home", lambda: home(api, args.move_timeout))
        run.step("level", lambda: level(api, args.move_timeout))
        run.step("probe", lambda: probe(api, args.move_timeout, args.probes, args.probe_limit))
        run.step("print", lambda: print_file(api, name, data, args.print_timeout))
        if started:
            read_logs(run, stack, folder, args.expect)
    finally:
        if stack.replaced and not args.keep:
            stack.stop_ours()

    folder.mkdir(parents=True, exist_ok=True)
    result = {"passed": not run.failed, "run": info, "gcode": name, "steps": run.steps}
    (folder / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(f"\n{'FAILED' if run.failed else 'PASSED'}. Logs: {folder}")
    return 1 if run.failed else 0


if __name__ == "__main__":
    sys.exit(main())
