"""Folders. `local/` lives in the main checkout, shared by every worktree."""

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.append(str(ROOT / "host"))

import printer as printers  # noqa: E402

CATALOG = ROOT / "catalog"
SCHEMA = CATALOG / "schema"
PARTS = CATALOG / "parts"
PRINTERS = ROOT / "printers"


def config_file(name: str) -> Path:
    """The file that a parts.toml names as the printer's config: printers/<name>/config/..., or the same
    in the folder that DW_CONFIGS names if the printer has no config of its own."""
    file, folder = ROOT / name, ROOT / "printers"
    if file.exists() or not file.is_relative_to(folder):
        return file
    printer, _, *rest = file.relative_to(folder).parts
    return printers.config_folder(printer).joinpath(*rest)


def _main_checkout() -> Path:
    """The main checkout's folder: a worktree's git folder is <main>/.git/worktrees/<name>."""
    out = subprocess.run(
        ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
        cwd=ROOT, capture_output=True, text=True, check=True,
    ).stdout.strip()  # fmt: skip
    return Path(out).parent


LOCAL = Path(os.environ.get("DW_LOCAL", "") or _main_checkout() / "local")
CAD = LOCAL / "cad"
MODELS = LOCAL / "models"
OUT = LOCAL / "catalog"
# The tests' made-up printer.
MODDED = ROOT / "tests" / "fixtures" / "modded"
