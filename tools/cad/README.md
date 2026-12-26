# CAD to 3D models

Turns the published CAD (STEP files) of Voron printers and their parts into the models the web page
shows (`local/models/*.glb`): every part named, in its place, with coarser versions for looking at it
from farther away. It also works out what moves with what, and stretches Voron's 250 mm drawing to the
other sizes.

`tools/get_models.py` runs these for the printers that come with this project; this page is for making others.
CAD and models go in `local/`, never into git: some licenses don't allow sharing.
Each command is run from the repo's folder, and says more in its file's first lines.

| To | Run |
|---|---|
| Download the CAD, at pinned versions with checked hashes | `uv run --no-project python tools/cad/fetch.py` |
| Make a frame's model | `uv run --project tools/cad python -I tools/cad/step2glb.py --assembly catalog/voron24-350/frame.toml` |
| Make a toolhead's model | the same with `--assembly catalog/toolhead-stock/assembly.toml` |
| Work out what moves: motors, belts, rails | `uv run --project tools/cad python -I tools/cad/structure.py catalog/voron24-350/frame.toml` |
| Mark parts nobody can see | `node tools/cad/preview/hidden.mts toolhead-stock.glb` |
| Write what each model holds, in `local/models/README.md` | `uv run --project tools/cad python -I tools/cad/describe.py` |

What goes into a model is in `catalog/<model>/`: `assembly.toml` lists the parts, `frame.toml` the size,
and `catalog/sources.toml` where each file comes from and its license. One toolhead can take groups from
another's with `[[include]]`. `docs/architecture.md`,
"Models", has the format.

**Checks:** `check.py` finds parts that run into each other, `check_size.py` compares a resized frame with
known lengths, and `render.py` makes pictures in Blender. The tests need no CAD and no models:

```powershell
uv run --project tools/cad python -I tools/cad/test_cad.py
```
