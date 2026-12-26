"""Make the config of a printer with an EMU: ours, plus what Happy Hare's own installer writes for it.

    uv run --no-project python emu/make_config.py [ten-color] [--lanes 5|10] [--real]

The installer runs unmodified, in a container with no network, on `printers/<name>/changer.config`
and this many lane boards. The result goes to `local/emu/<lanes>-<hash of everything that went in>/`,
so the same input is made once:

    config/      printer.cfg and mmu/, for Klipper
    klipper/     Happy Hare's modules, where they belong in Klipper's folder
    moonraker/   and in Moonraker's
    choices      every installer setting, chosen or default

`--real` leaves out what's only for the simulator: the humidity sensors on software I2C, because the
simulated boards have no I2C hardware. The Solo Lane Board wires the sensor to pins with both.
"""

import argparse
import hashlib
import io
import os
import re
import subprocess
import sys
import tarfile
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "emu")]

import fetch  # noqa: E402
from printer import designs, folder  # noqa: E402

HERE = ROOT / "emu"
IMAGE = "gg-emu-installer"
HOME = "/home/dw/printer_data/config"  # where host/ keeps the config; Happy Hare writes it down

INSIDE = f"""
set -e
cp -r /src /opt/Happy-Hare && cd /opt/Happy-Hare && chmod +x install.sh installer/*.sh
mkdir -p /opt/klipper/klippy/extras /opt/moonraker/moonraker/components {HOME}
touch {HOME}/printer.cfg {HOME}/moonraker.conf
cat > .mmu_config
export TERM=dumb F_NO_SERVICE=y
./install.sh -r -z -s -y -k /opt/klipper -c {HOME} -m /opt/moonraker </dev/null >/tmp/log 2>&1 \\
  || {{ cat /tmp/log >&2; exit 1; }}
export CONFIG_KLIPPER_HOME=/opt/klipper CONFIG_KLIPPER_CONFIG_HOME={HOME} \\
  CONFIG_MOONRAKER_HOME=/opt/moonraker
touch -t 200001010000 .mmu_config
make olddefconfig >/tmp/log 2>&1 || {{ cat /tmp/log >&2; exit 1; }}
mkdir /out && cp -rL {HOME} /out/config && cp -rL /opt/klipper /out/klipper
cp -rL /opt/moonraker /out/moonraker && cp .mmu_config /out/choices
find /out -name '__pycache__' -prune -o -type f -print | tar -c --mtime=@0 -T - 2>/dev/null
"""


class ConfigError(Exception):
    pass


def lane_uuid(lane: int) -> str:
    """Made up. A real board's id comes from its chip."""
    return f"e5000000{lane:04x}"


def choices(name: str, lanes: int, real: bool) -> str:
    lines = [(folder(name) / "changer.config").read_text(encoding="utf-8")]
    lines += ["# Added by emu/make_config.py. PLACEHOLDER: every id here is made up.",
              f"CONFIG_PARAM_NUM_GATES={lanes}"]  # fmt: skip
    for lane in range(lanes):
        lines += [f"CONFIG_CHOICE_MMU_CANBUS_UUID_OTHER_{lane}=y",
                  f'CONFIG_MMU_CANBUS_UUID_OTHER_{lane}="{lane_uuid(lane)}"',
                  f'CONFIG_MMU_CANBUS_INTERFACE_OTHER_{lane}="can0"']  # fmt: skip
        if not real:
            board = f"unit0_gate{lane}"
            lines += [f"CONFIG_CHOICE_ENVIRONMENT_SENSOR_I2C_SOFTWARE_{lane}=y",
                      f'CONFIG_PIN_ENVIRONMENT_SENSOR_I2C_SCL_{lane}="{board}:PB10"',
                      f'CONFIG_PIN_ENVIRONMENT_SENSOR_I2C_SDA_{lane}="{board}:PB11"']  # fmt: skip
    return "\n".join(lines) + "\n"


def check(asked: str, resolved: str) -> None:
    """The installer drops a setting it doesn't know without a word. Refuse that."""
    got = {k: v.strip().strip('"') for k, v in re.findall(r"(?m)^(CONFIG_\w+)=(.*?)(?: #~.*)?$", resolved)}
    for key, value in re.findall(r"(?m)^(CONFIG_\w+)=(.*)$", asked):
        if got.get(key) != value.strip().strip('"'):
            raise ConfigError(f"the installer didn't take {key}={value}: it has {got.get(key)}")


def make(name: str, lanes: int = 10, real: bool = False) -> Path:
    projects = tomllib.loads((HERE / "software.toml").read_text(encoding="utf-8"))
    asked = choices(name, lanes, real)
    own = (folder(name) / "config" / "printer.cfg").read_bytes()
    parts = (asked.encode(), own, INSIDE.encode(), projects["happy-hare"]["commit"].encode(),
             (HERE / "Dockerfile.installer").read_bytes())  # fmt: skip
    digest = hashlib.sha256(b"\0".join(parts)).hexdigest()[:10]
    out = ROOT / "local" / "emu" / f"{lanes}{'-real' if real else ''}-{digest}"
    if (out / "choices").exists():
        return out
    source = fetch.folder("happy-hare", projects["happy-hare"])
    if not (source / "install.sh").exists():
        raise ConfigError("run emu/fetch.py first")
    command = ["bash", "-c", INSIDE]
    if not os.environ.get("DW_INSTALLER_HERE"):  # docker/Dockerfile runs this in such a container
        subprocess.run(["docker", "build", "-q", "-t", IMAGE, "-f", str(HERE / "Dockerfile.installer"),
                        str(HERE)], check=True, stdout=subprocess.DEVNULL)  # fmt: skip
        command = ["docker", "run", "--rm", "-i", "--network", "none", "--name", "gg-emu-installer-run",
                   "-v", f"{source.as_posix()}:/src:ro", IMAGE, *command]  # fmt: skip
    run = subprocess.run(command, input=asked.encode(), capture_output=True)
    if run.returncode:
        raise ConfigError("the installer failed:\n" + run.stderr.decode(errors="replace")[-2000:])
    files = {}
    for member in (archive := tarfile.open(fileobj=io.BytesIO(run.stdout))):
        if member.isfile():
            files[member.name.removeprefix("/").removeprefix("out/")] = archive.extractfile(member).read()
    check(asked, files["choices"].decode())
    # The installer adds its includes to printer.cfg, and ours replaces that file.
    for line in re.findall(r"(?m)^\[include .*?\]", files["config/printer.cfg"].decode()):
        if line not in own.decode():
            raise ConfigError(f"printers/{name}/config/printer.cfg needs {line}")
    files["config/printer.cfg"] = own
    # `choices` goes last: with it there, the folder is whole.
    for path in sorted(files, key=lambda n: n == "choices"):
        target = (out / path).resolve()
        if not target.is_relative_to(out.resolve()):
            raise ConfigError(f"refusing path {path!r}")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(files[path])
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", nargs="?", choices=designs(), default=designs()[0])
    parser.add_argument("--lanes", type=int, choices=range(1, 13), default=10, metavar="1-12")
    parser.add_argument("--real", action="store_true", help="as the real printer would have it")
    args = parser.parse_args()
    try:
        print(make(args.printer, args.lanes, args.real))
    except ConfigError as e:
        print(f"Can't make the config: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
