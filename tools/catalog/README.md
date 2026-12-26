# Parts catalog

Answers "what if I put this part on that printer?": whether it fits together, what's missing, what
hits what, what it weighs, and which lines of `printer.cfg` change. The web page shows its answers.

- `catalog/parts/` has one file for each part. Every number says how it's known: published, measured,
  derived or a guess.
- `printers/<name>/parts.toml` is what's on the printer, and `printers/<name>/what-if/` has the trial builds.
  Their `[[swap]]` tables say where the page's Parts panel lists them.
- `catalog/schema/` explains the format.

Run these in `tools/catalog`. Each says more in its file's first lines.

| To | Run |
|---|---|
| Check a printer as it is | `uv run python workshop.py voron-24` |
| Try a build | `uv run python workshop.py voron-24 a4t-g2` |
| Do every build, for the web page | `uv run python workshop.py --all` |
| Also move the toolhead everywhere it can go, and look for contact | add `--clearance` (a minute or two for a new build) |
| Check every claim in the catalog | `uv run python catalog.py`, and with `--links` its sources on GitHub |
| Download the CAD that `--clearance` needs | `uv run python fetch.py` |

Answers go to `local/catalog/<printer>/<build>.json`. A trial build also gets a `.patch` with the config
change it proposes. The printer's own config is never changed.

**Tests:** `uv run pytest`. Those that need CAD, or a model from `tools/cad`, are skipped if it isn't
there. The last lines say how many were, why, and how to get what they need.
