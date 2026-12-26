"""Where things live. `local/` belongs to the main checkout, even when run from a worktree."""

import os
import subprocess
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CATALOG = ROOT / "catalog"


def _local() -> Path:
    if os.environ.get("DW_LOCAL"):
        return Path(os.environ["DW_LOCAL"])
    try:
        out = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
                             cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()  # fmt: skip
        return Path(out).parent / "local"
    except (OSError, subprocess.CalledProcessError):
        return ROOT / "local"


LOCAL = _local()


def sources() -> dict:
    """Published CAD by id: catalog/sources.toml, then the parts catalog's own list."""
    parts = tomllib.loads((CATALOG / "schema" / "sources.toml").read_text(encoding="utf-8"))
    own = tomllib.loads((CATALOG / "sources.toml").read_text(encoding="utf-8"))["sources"]
    return {**parts, **own, "made": {"name": "Stand-ins drawn by tools/cad/made.py", "license": "ours"}}
