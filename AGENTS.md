# Ghost Gantry: notes for coding agents

A simulator of a Voron 2.4: real Klipper host and firmware code, a simulated machine, and a 3D workshop in the
browser. `README.md` says how to run it, `docs/architecture.md` how the pieces meet: keep it right when you change one.

| Area | Folder |
|---|---|
| Virtual board (C) and Klipper builds | `firmware/` |
| Simulator (Rust workspace) | `core/` |
| The app people run: one Dockerfile, `compose.yaml` | `docker/` |
| Klipper host, Moonraker, Mainsail for work on the project | `host/` |
| Browser workshop (TypeScript, three.js) | `web/` |
| CAD import (Python) | `tools/cad/` |
| One file per part; one build per printer | `catalog/`, `printers/` |
| Filament changer | `emu/` |
| Logo, made by `make.mjs` | `brand/` |

## Never

- **Contact a real printer.** No code here holds a real printer's address.
- Commit CAD, 3D models made from it, G-code, printers' logs or secrets. Big or downloaded files go in `local/`, which
  git ignores. Some CAD licenses don't allow sharing, and some makers state none.
- Publish a port beyond `127.0.0.1`.
- Stop or delete a Docker container, image or volume that isn't named `gg-*` or `ghost-gantry*`.
- Say something works because it compiles. Run it, and report the measured result, good or bad.

## Always

- Name every simulated printer `SIM <name>`, so nobody mistakes it for a real one.
- Docker names start with `gg-`; the app's, with `ghost-gantry`. Ports are assigned in `docs/architecture.md`.
- Mark an invented number as what it is: `GUESS`, `EXAMPLE`, or `known = "guess"` in the catalog.
- Rust and C tools run in Docker (`tools/rust.sh`), Python through `uv`.
- Only one program at a time may measure or take pictures with the graphics card: `gpuLock` in
  `web/bench/tools/local.mts` sees to it.
- Before a commit: `uv run --no-project python .githooks/check_staged.py --all`, and your area's tests (`README.md`).
  `git config core.hooksPath .githooks` runs the check at each commit, and at each push one that keeps private history
  out of the public repo (`.githooks/check_push.py`).
