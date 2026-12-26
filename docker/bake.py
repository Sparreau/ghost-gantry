"""Make every printer's config ready, while the app's images are built (docker/Dockerfile).

    python3 docker/bake.py <configs> <OrcaSlicer presets>

The configs folder gets one folder for each printer, and `printers.json`, the list of them for the page. A mistake in a config stops the build here, with the reason, before anything that runs is replaced.
"""

import json
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "host" / "orca"), str(ROOT / "emu" / "orca")]
os.environ["DW_INSTALLER_HERE"] = "1"  # emu/make_config.py: this is the installer's container already

import make_preset  # noqa: E402
import prepare  # noqa: E402
import preset as changer_preset  # noqa: E402
from printer import Printer, config_folder, folder, for_page, names  # noqa: E402

PAGE = "127.0.0.1:28000"


def main() -> None:
    configs, presets = Path(sys.argv[1]), Path(sys.argv[2])
    presets.mkdir(parents=True)
    for name in names():
        printer, out = Printer.load(name), configs / name
        if (said := printer.described["printer"]["name"]) != printer.sim_name:
            raise SystemExit(f"printers/{name} says that its name is {said!r}. It has to be {printer.sim_name!r}.")
        try:
            if (outside := config_folder(name)) != folder(name) / "config":
                # The other images take printers/ from here, whole. Only the .cfg files: others may hold keys
                for path, data in prepare.read_config(name).items():
                    target = folder(name) / "config" / path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
                print(f"SIM {name}'s config comes from {outside}")
            for what, commit in printer.build_args.items():
                if os.environ.get(what) != commit:
                    raise SystemExit(f"printers/{name}/host.toml says {what} {commit}, and compose.yaml says "
                                     f"{os.environ.get(what)}. They have to be the same.")  # fmt: skip
            # docker/run.py fills in whose requests Moonraker accepts: Docker picks the addresses
            prepare.prepare(name, out, trusted="@TRUSTED@")
        except prepare.PrepareError as e:
            raise SystemExit(f"printers/{name}/config can't be used: {e}") from None
        if not printer.design:
            shutil.copy(printer.build_file(), out / "build.toml")
        (out / "app.json").write_text(json.dumps(printer.app))
        (out / "boards.json").write_text(json.dumps(printer.boards(out / "build.toml")))
        shutil.rmtree(out / "real", ignore_errors=True)

        made = changer_preset.make(name) if printer.design else make_preset.make_preset(name)
        made["print_host"] = f"{PAGE}/sim/{name}"
        (presets / f"SIM-{name}.json").write_text(json.dumps(made, indent="\t") + "\n", encoding="utf-8")
    (configs / "printers.json").write_text(json.dumps(for_page()))


if __name__ == "__main__":
    main()
