import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import build as builds
import catalog
import paths
import rules
import workshop

MODDED = paths.MODDED


@pytest.fixture(scope="session")
def cat():
    return catalog.load()


@pytest.fixture(scope="session")
def printer(cat):
    return builds.load(MODDED / "parts.toml", cat)


@pytest.fixture(scope="session")
def cfg(printer):
    return workshop.config_of(printer.entry)[0]


@pytest.fixture
def trial(cat, tmp_path):
    """Make a trial build from a saved one, with some pieces swapped: {id: part} or {id: (part, on)}."""

    def make(name="a4t-g2", swap=(), drop=(), add=()):
        text = (MODDED / "what-if" / f"{name}.toml").read_text(encoding="utf-8")
        text = text.replace('base = "../parts.toml"', f'base = "{(MODDED / "parts.toml").as_posix()}"')
        head, *entries = text.split("[[part]]")
        swap, out = dict(swap), []
        for e in entries:
            pid = e.split('id = "', 1)[1].split('"', 1)[0]
            if pid in drop:
                continue
            if pid in swap:
                part, on = swap[pid] if isinstance(swap[pid], tuple) else (swap[pid], e.split('on = "', 1)[1].split('"', 1)[0])
                e = f'\nid = "{pid}"\npart = "{part}"\non = "{on}"\n\n'
            out.append(e)
        out += [f'\nid = "{i}"\npart = "{p}"\non = "{o}"\n\n' for i, p, o in add]
        path = tmp_path / "trial.toml"
        path.write_text("[[part]]".join([head, *out]), encoding="utf-8")
        return builds.load(path, cat)

    return make


@pytest.fixture
def review(cat, cfg):
    return lambda b: rules.review(b, cat, cfg)
