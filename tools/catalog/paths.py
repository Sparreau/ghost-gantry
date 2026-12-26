"""Folders. `local/` lives in the main checkout, shared by every worktree."""

import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CATALOG = ROOT / "catalog"
SCHEMA = CATALOG / "schema"
PARTS = CATALOG / "parts"
PRINTERS = ROOT / "printers"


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
