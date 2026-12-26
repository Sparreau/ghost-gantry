"""What sets one simulated printer's Klipper host apart: `printers/<name>/host.toml`.

Everything here that names a container, port, network, version or color gets it from this file,
so a printer is added by writing one, and several can run at once.
"""

import ipaddress
import os
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT = "voron-24"


def folder(name: str = "") -> Path:
    """`printers/`, or DW_PRINTERS: changed copies for a test, which must have ids of their own."""
    return Path(os.environ.get("DW_PRINTERS") or ROOT / "printers") / name


def simulator() -> tuple[Path, str]:
    """The folder `simd` comes from, and the Docker volume its build is in.

    tools/rust.sh builds each worktree into a volume of its own. DW_SIMD_TREE picks another worktree.
    """
    tree = Path(os.environ.get("DW_SIMD_TREE") or ROOT).resolve()
    return tree, os.environ.get("DW_SIMD_TARGET") or f"gg-target-{tree.name}"


def names() -> list[str]:
    return sorted(p.parent.name for p in folder().glob("*/host.toml"))


@dataclass(frozen=True)
class Printer:
    name: str
    id: str
    subnet: ipaddress.IPv4Network
    klipper: dict
    moonraker: dict
    ports: dict
    dictionaries: dict
    theme: dict
    orca: dict
    # Its config is made by a script when it starts, not kept in config/.
    design: dict | None = None

    @classmethod
    def load(cls, name: str) -> "Printer":
        file = folder(name) / "host.toml"
        data = tomllib.loads(file.read_text(encoding="utf-8"))
        stack = data.pop("stack")
        if not re.fullmatch(r"[a-z][a-z0-9]*", stack["id"]):
            raise ValueError(f"{file}: id must be lower-case letters and digits")
        return cls(name=name, id=stack["id"], subnet=ipaddress.ip_network(stack["subnet"]), **data)

    @property
    def sim_name(self) -> str:
        return f"SIM {self.name}"

    @property
    def project(self) -> str:
        """The compose project. Every container, image, volume and network starts with it."""
        return f"gg-{self.id}"

    def container(self, what: str) -> str:
        return f"{self.project}-{what}"

    @property
    def moonraker_url(self) -> str:
        return f"http://127.0.0.1:{self.ports['moonraker']}"

    @property
    def mainsail_url(self) -> str:
        return f"http://127.0.0.1:{self.ports['mainsail']}"

    def address(self, what: str) -> str:
        """Fixed addresses in the printer's own network."""
        return str(self.subnet[{"gateway": 1, "net": 2, "mainsail": 3}[what]])

    @property
    def build_args(self) -> dict[str, str]:
        return {"KLIPPER_COMMIT": self.klipper["commit"],
                "MOONRAKER_COMMIT": self.moonraker["commit"]}  # fmt: skip

    def build_file(self) -> Path:
        """What `simd` runs. DW_SIMD_TREE's own file wins, as the rest of `simd` comes from there."""
        tree = os.environ.get("DW_SIMD_TREE")
        files = [Path(tree) / "printers" / self.name / "build.toml"] if tree else []
        files.append(folder(self.name) / "build.toml")
        return next((f for f in files if f.exists()), files[-1])

    def boards(self, build: Path) -> dict[str, str]:
        """Each board's firmware dictionary, by Klipper's name for the board. `build`: what `simd` runs."""
        if not self.design:
            return dict(self.dictionaries)
        # The number of lanes, each with a board, is only known once the design is made
        made = tomllib.loads(build.read_text(encoding="utf-8"))["boards"]
        found = {name: b["firmware"] for name, b in made.items() if "canbus_uuid" in b}
        return found | {"mcu": self.dictionaries["mcu"]}

    @property
    def material(self) -> str:
        """The filament on the simulated printer at the start. A design's build file is made from
        its `machine.toml` when it starts, so that says it."""
        file = folder(self.name) / "machine.toml" if self.design else self.build_file()
        return tomllib.loads(file.read_text(encoding="utf-8"))["machine"]["filament"]["material"]

    def compose_env(self) -> dict[str, str]:
        """The variables in host/compose*.yml."""
        return self.build_args | {
            "DW_ID": self.id,
            "DW_PRINTER": self.name,
            "DW_SUBNET": str(self.subnet),
            "DW_GATEWAY": self.address("gateway"),
            "DW_NET_IP": self.address("net"),
            "DW_MAINSAIL_IP": self.address("mainsail"),
            "DW_SIMD_PORT": str(self.ports["simd"]),
            "DW_MOONRAKER_PORT": str(self.ports["moonraker"]),
            "DW_MAINSAIL_PORT": str(self.ports["mainsail"]),
            "DW_BUILD_FILE": self.build_file().as_posix(),
            "DW_SIMD_TARGET": simulator()[1],
            "DW_PARTS": self.build_file().parent.as_posix(),
        } | ({"DW_FIRMWARE": (ROOT / self.design["firmware"]).as_posix()} if self.design else {})
