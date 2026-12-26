# The printers' host side

**To just use a simulated printer, `start.cmd` is all you need** (README.md). This folder is for work on the project: it
runs each printer in containers of its own, straight from the files here, on ports of their own.

The real Klipper, Moonraker and Mainsail in Docker, one set for each simulated printer. How it fits
together is in `docs/architecture.md`; each program says in its first lines how to run it.

| File | What it does |
|---|---|
| `workshop.py` | Starts and stops a printer and the page together: `uv run --no-project python host/workshop.py start voron-24` |
| `sim.py` | Starts, stops and inspects one printer |
| `prepare.py` | Copies a printer's config out of `printers/<name>/config/`, with its overrides |
| `printer.py` | Reads `printers/<name>/host.toml` |
| `orca/` | An OrcaSlicer preset for each simulated printer |

## Sharing one Docker

Every folder with a copy of this repo uses the same Docker, and a printer has the same containers and
ports in each. So only one folder can run `voron-24` at a time.

- `sim.py up`, `workshop.py start`, `tests/run_test.py` and `tests/test_host.py` change nothing if the printer
  is printing or paused, or if another folder started it. They say what's running, since when and
  from where. `--replace` goes ahead anyway.
- `sim.py stop` does stop a printer that another folder started: look at `docker ps` first.
- They build the simulator from this folder's code first, so an old build never runs. With
  `DW_SIMD_TREE`, which runs another folder's simulator, they don't build there: if its build is
  older than its code, they stop and give the command. A printer that's already running keeps the
  build it started with.
- For a long run beside other work, use a folder of its own and give the printer another id, other
  ports and another subnet in that folder's `printers/<name>/host.toml`. Don't commit those.
- **An image that compose built carries the printer's project label, and so does every container made
  from it.** `sim.py` leaves those alone, but anything that looks only at that label stops them with the
  printer. If you
  `docker run` something from `gg-v24-host-simd`, give it a label of its own:
  `--label com.docker.compose.project=gg-<something else>`.
