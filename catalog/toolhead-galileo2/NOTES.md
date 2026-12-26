# Stealthburner with a Galileo 2, on a Tap

`../toolhead-stock` with another extruder. What's below holds for both.

The origin is a fixed point on the X carriage, the same as the frames'. **The nozzle tip is 0.49 mm under
it**; structure.json has it as `nozzle.at`.

- `tap_fixed` moves with the X carriage. `tap_moving` lifts straight up when the nozzle taps.
- **Tap is drawn at rest.** In its own CAD the faces of both pairs of magnets lie on each other
  (0.000 mm apart), and the sensor's flag is 0.45 mm past the middle of the sensor, so its light is
  blocked. Each mm of lift opens the magnets by 0.30 mm.
- **By this CAD the sensor changes after about 0.45 mm of lift.** The slit isn't drawn, so that's its
  middle. On real printers the saved `z_offset` is usually larger: believe the printer.
- The X rail's block has its front face at CAD Y 32.15, and its four holes at X +/-10, Z 39.08 and 59.08.
- Turning parts: `5015 fan impeller` (axis along CAD Y through X 0.5, Z 100.3) and `4010 hotend fan
  impeller`, which is cut out of its frame here: the CAD has the two as one solid.
- **Guesses:** the Tap sensor board, the cable anchor, and which parts are main or accent color.
  Finishes of the gears are guesses.
- The toolhead board's CAD is 0.62 mm thick (a real one is 1.6). Its outer face is in the right place.
