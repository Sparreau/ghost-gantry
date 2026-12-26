# Credits and licenses

## In this repository

| What | From | License |
|---|---|---|
| Everything not listed here | Ghost Gantry | GPL-3.0 |
| `printers/voron-24/config/printer.cfg`, `printers/voron-250/config/printer.cfg` | [Voron 2.4 stock Octopus config](https://github.com/VoronDesign/Voron-2/blob/7b32e405f0719881cca782500c822e01e3b16bf2/firmware/klipper_configurations/Octopus/Voron2_Octopus_Config.cfg), with changes marked `GG` | GPL-3.0, Voron Design |
| `firmware/board/`, `firmware/quicklook/` | Written against, and in part from, [Klipper](https://github.com/Klipper3d/klipper) | GPL-3.0, Kevin O'Connor and contributors |
| `web/public/room/` | Models and textures from [Poly Haven](https://polyhaven.com), baked into one room. `web/tools/room/fetch.mjs` lists them | CC0 |
| `brand/`, `web/public/logo.png`, `web/public/icon.png` | The logo, drawn by `brand/make.mjs`. Its letters are set in [Tomorrow](https://fonts.google.com/specimen/Tomorrow) by Tony de Marco and Monica Rizzolli; the font itself isn't included | GPL-3.0; the font is under the SIL Open Font License 1.1 |
| `docs/images/` | Pictures of the page. They show parts designed by the makers listed [below](#cad-that-toolsget_modelspy-gets-from-its-makers) | CC BY-NC-SA 4.0, as some of those designs require |
| `catalog/` | Facts about parts: sizes, joints and settings, each with a link to where it's published. No CAD | GPL-3.0; the facts are the makers' |

## Downloaded when you build or start it

| What | License |
|---|---|
| [Klipper](https://github.com/Klipper3d/klipper) | GPL-3.0 |
| [Moonraker](https://github.com/Arksine/moonraker) | GPL-3.0 |
| [Mainsail](https://github.com/mainsail-crew/mainsail) | GPL-3.0 |
| [Happy Hare](https://github.com/moggieuk/Happy-Hare), for SIM ten-color | GPL-3.0 |
| [three.js](https://github.com/mrdoob/three.js), [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh), [three-gpu-pathtracer](https://github.com/gkjohnson/three-gpu-pathtracer) | MIT |
| Rust crates and Python packages, listed in `core/Cargo.lock` and the `uv.lock` files | Their own |

## CAD that `tools/get_models.py` gets from its makers

It isn't in this repository, and neither are the models made from it. "None stated" means that the maker names no license,
so keep those files, and what's made from them, to yourself. **CC BY-NC-SA and Annex's license don't allow commercial
use**, and both want the maker named, a link to the license and a word on what was changed. That goes for a picture or a
film of the model too. What this project changes: the parts are put together, colored and turned into triangles, and
the Sherpa Mini's motor is cut in two so that its gear can turn.

The hotends of the Dragon, Rapido, V6 and Bambu-style mounts are plain shapes this project draws itself
(`tools/cad/made.py`): their makers' names only say which hotend a mount is for.

| Part | Maker | License |
|---|---|---|
| [Voron 2.4](https://github.com/VoronDesign/Voron-2), [Stealthburner and Clockwork 2](https://github.com/VoronDesign/Voron-Stealthburner), [Tap](https://github.com/VoronDesign/Voron-Tap) | Voron Design | GPL-3.0 |
| [Galileo 2](https://github.com/JaredC01/Galileo2) | JaredC01 | GPL-3.0 |
| [WristWatch G2](https://github.com/tetsu97/WristWatch-G2-Extruder) | tetsu97 | GPL-3.0 |
| [WristWatch BMG](https://github.com/bythorsthunder/Voron_Mods), as drawn in A4T and A4Tv2 for their own spacing | bythorsthunder; A4T's version DW-Tas and Armchair Heavy Industries | GPL-3.0; A4T's version CC BY-NC-SA 4.0 |
| [Sherpa Mini](https://github.com/Annex-Engineering/Sherpa_Mini-Extruder) | Annex Engineering | [ANNEX Engineering License Agreement](https://github.com/Annex-Engineering/ANNEX-Engineering-License-Agreement): personal, academic or non-commercial use only |
| [Ramalama2's front idlers](https://github.com/Ramalama2/Voron-2-Mods) | Ramalama2 | GPL-3.0 |
| [Beefy Front Idlers](https://github.com/clee/VoronBFI) | clee | GPL-3.0 |
| [A4T](https://github.com/Armchair-Heavy-Industries/A4T) | Armchair Heavy Industries | CC BY-NC-SA 4.0 |
| [A4Tv2](https://github.com/DW-Tas/A4Tv2), [EMU](https://github.com/DW-Tas/EMU), [Crossbow](https://github.com/DW-Tas/Crossbow-Filament-Cutter), [Printed Xol Carriage v2](https://github.com/DW-Tas/Printed-Xol-Carriage-v2) | DW-Tas | CC BY-NC-SA 4.0 |
| [Octopus](https://github.com/bigtreetech/BIGTREETECH-OCTOPUS-V1.0), [EBB](https://github.com/bigtreetech/EBB) | BIGTREETECH | None stated |

`catalog/sources.toml` and `catalog/schema/sources.toml` have every file's version, link and license.

"Voron" is Voron Design's name, used here only to say which printer is simulated. This project isn't affiliated with or
endorsed by Voron Design or any other maker named here.
