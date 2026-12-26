# Print from OrcaSlicer to a simulated printer

Written for OrcaSlicer 2.5.

**Tested without OrcaSlicer's window:** a script sent the simulated printers the same requests that OrcaSlicer's
**Test** and **Upload and Print** send. Nobody has clicked through the steps below with this preset yet, so a button may
have another name than it has here, and the preset may need a touch: say so if it does.

## Once

1. Start Ghost Gantry with `start.cmd`, and download the preset for
   [SIM voron-24](http://127.0.0.1:28000/orca/SIM-voron-24.json) or
   [SIM ten-color](http://127.0.0.1:28000/orca/SIM-ten-color.json).
2. In OrcaSlicer: **File > Import > Import Configs**, and pick that file. It should say that 1 config was imported.
3. Choose **SIM voron-24** in the printer list. To check the connection, click the Wi-Fi icon beside the printer's name,
   then **Test**. It should say that the connection to OctoPrint is working: Klipper printers answer in OctoPrint's way.
   The test fails if the simulated printer isn't running.

The preset builds on OrcaSlicer's own `MyKlipper 0.4 nozzle`, so the filament and process profiles for that printer fit.
What the ten-color one adds is in [docs/emu.md](../../docs/emu.md#orcaslicer).

For a printer started with `host/workshop.py` or `host/sim.py`, which has ports of its own,
`uv run --no-project python host/orca/make_preset.py voron-24` writes a preset to `local/orca/`.

## Each time

1. Start the simulator, if it isn't running.
2. In OrcaSlicer, **check that the printer is SIM voron-24**, above all if you have a real one in the same list.
3. Click **Slice plate**, then **Print**. If that button says something else, choose Print with the arrow beside it.
4. A window asks for the file's name. Click **Upload and Print**, or **Upload** to only send it.
5. The Device tab shows the simulator's Mainsail, marked SIMULATOR. The bed heats as slowly as a real one, so the first
   line of plastic takes a while.

## Slice as you do for your own printer

Better than this preset is a copy of your own: the simulator then prints what your printer would.

1. In OrcaSlicer, choose your printer's preset and save it under a new name that starts with `SIM`.
2. Click the Wi-Fi icon and change the address to `127.0.0.1:28000/sim/voron-24`. Remove the API key, if there is one.
3. Its start G-code has to use macros that `printers/voron-24/config/printer.cfg` has. Copy yours in there.

## How a Klipper preset points at its printer

From OrcaSlicer 2.5.4's source (`OctoPrint.cpp`, `PrintHost.cpp`, `PresetBundle.cpp`):

| Setting | What it does | Here |
|---|---|---|
| `print_host` | Where files go. `http://` is added if it's missing | `127.0.0.1:28000/sim/voron-24` |
| `host_type` | Left out, so it's the default, `octoprint` ("Octo/Klipper") | Same |
| `print_host_webui` | The Device tab's page. Empty means `print_host` | Empty |
| `printhost_apikey` | Sent as `X-Api-Key` | Empty |

- **Test**, and every upload first: `GET /api/version`. The reply's `text` must start with
  `OctoPrint`, which Moonraker's `[octoprint_compat]` does.
- **Upload**: `POST /api/files/local`, a form with `print` (`true` or `false`), `path` and `file`.
- The address is Mainsail's, not Moonraker's: the app passes `/api` on to Moonraker, and the Device tab gets a page to
  show. `web/mock/serve.test.mts` and `tests/test_host.py` send the same requests.
- An imported file must have `printer_settings_id`, `name`, `version` and an `inherits` that OrcaSlicer knows, or it's
  skipped.

## Slicing without the window

OrcaSlicer's command line works too, and with a data folder of its own it leaves your settings alone:

```
orca-slicer.exe --datadir DATA --curr-bed-type "High Temp Plate" --arrange 1 --slice 0 --outputdir OUT
  --load-settings "DATA\user\default\machine\SIM voron-24.json;DATA\user\default\process\<process>.json"
  --load-filaments "DATA\user\default\filament\<filament>.json" model.stl
```

- **Never leave out `--datadir` or `--slice`.** By its source, it falls back to your own settings folder without the
  first, and opens its window without the second.
- `DATA` must exist. The presets must be inside it, as above, or their `inherits` isn't followed. It also needs
  `DATA\system`, with `Custom`, `Custom.opc` and `OrcaFilamentLibrary.opc` from the program's `resources\profiles`.
- Without `--curr-bed-type` it assumes a cold plate and writes `M190 S0`.
- It writes no thumbnails into the G-code. The window does.
