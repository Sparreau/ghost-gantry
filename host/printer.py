"""The simulated printers: one folder each in `printers/`, with a `host.toml`.

    uv run --no-project python host/printer.py      the list, as the page's server reads it

Everything that names a printer, container, port, network, version or color gets it from here, so a
printer is added by adding a folder, and several can run at once.
"""

import ipaddress
import json
import os
import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT = "voron-24"


def folder(name: str = "") -> Path:
    """`printers/`, or DW_PRINTERS: changed copies for a test, which must have ids of their own."""
    return Path(os.environ.get("DW_PRINTERS") or ROOT / "printers") / name


def setting(name: str) -> str:
    """A setting of this PC's: from the environment, or from `.env`, where Docker Compose looks too."""
    if name in os.environ:
        return os.environ[name]
    file = ROOT / ".env"
    text = file.read_text(encoding="utf-8") if file.exists() else ""
    found = re.findall(rf"(?m)^{name}=(.*)$", text)
    return found[-1].strip().strip("\"'") if found else ""


def config_folder(name: str) -> Path:
    """Where a printer's config is: in its own folder or, without one there, in `<name>/config/` in
    the folder that DW_CONFIGS names. It's only ever read."""
    own, outside = folder(name) / "config", setting("DW_CONFIGS")
    return own if own.exists() or not outside else Path(outside) / name / "config"


def simulator() -> tuple[Path, str]:
    """The folder `simd` comes from, and the Docker volume its build is in.

    tools/rust.sh builds each worktree into a volume of its own. DW_SIMD_TREE picks another worktree.
    """
    tree = Path(os.environ.get("DW_SIMD_TREE") or ROOT).resolve()
    return tree, os.environ.get("DW_SIMD_TARGET") or f"gg-target-{tree.name}"


def names() -> list[str]:
    """Every printer there is, but for the ones that `printers/leave-out.txt` names, one on each line."""
    file = folder("leave-out.txt")
    left_out = file.read_text(encoding="utf-8").split() if file.exists() else []
    return sorted({p.parent.name for p in folder().glob("*/host.toml")} - set(left_out))


def designs() -> list[str]:
    """The printers with a filament changer, whose config a script makes."""
    return [name for name in names() if Printer.load(name).design]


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
    # In the app: whether it's on at first.
    app: dict = field(default_factory=dict)
    # How the page shows it: the colors of its printed parts and frame, and its changer's folder in catalog/.
    page: dict = field(default_factory=dict)
    # The 3D models that tools/get_models.py makes for it.
    models: list = field(default_factory=list)

    @classmethod
    def load(cls, name: str) -> "Printer":
        file = folder(name) / "host.toml"
        # It becomes a container's name and part of an address. The names refused are the app's own containers.
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name) or name in ("web", "quicklook", "models", "printer"):
            raise ValueError(f"{file.parent}: a printer's folder has a name in lower-case letters, digits and "
                             "hyphens, and not web, quicklook, models or printer")  # fmt: skip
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

    @property
    def described(self) -> dict:
        """What `simd` runs, as far as it's written down: a design's boards and devices are made later."""
        file = folder(self.name) / ("machine.toml" if self.design else "build.toml")
        return tomllib.loads(file.read_text(encoding="utf-8"))

    def for_page(self) -> dict:
        """What the page needs to know about it before it runs. web/src/app/printers.ts reads this."""
        described = self.described
        look = {"main": "#0c0c0e", "accent": "#b01414", "frame": "black"} | self.page
        changer = look.pop("changer", None)
        entry = {"id": self.name, "structure": described["printer"]["structure"], "ports": self.ports, "look": look}
        if changer:
            entry |= {"changer": changer, "spools": [s["color"] for s in described["spools"]]}
        return entry | ({"design": True} if self.design else {})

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


def for_page() -> list[dict]:
    """Every printer, for the page. The ones that are on at first come first."""
    printers = sorted((Printer.load(name) for name in names()), key=lambda p: (p.app.get("start") != "on", p.name))
    return [p.for_page() for p in printers]


if __name__ == "__main__":
    # The folder of its config is for the page's server only (web/vite.config.ts)
    print(json.dumps([p | {"config": config_folder(p["id"]).as_posix()} for p in for_page()]))
