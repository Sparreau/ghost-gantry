# A4T, WristWatch G2 and EBB36 on a Tap

The parts are those of `printers/voron-24/what-if/a4t-g2.toml`, joined where the parts catalog's joints
put them. The origin is `../toolhead-stock`'s, so `toolhead-a4t.glb` takes that file's place as it is.
A4T's nozzle is 0.60 mm behind the origin and 1.81 above it, from A4Tv2's own assembly. A Stealthburner's is
0.49 under the origin, so A4T holds it 2.30 mm higher.

A4T is published as single parts, so everything the cowling holds was placed by the cowling's shapes.

## Measured on the CAD

- Hotend fan (2510): in its 24 mm hole, against the inside of the front wall. The duct starts 0.24 mm behind it.
- Two 4010 blowers: in their 40 x 40 x 10 mm pockets, turned 10 degrees. Both are the same blower,
  because the inlet holes are off center in opposite ways.
- Nozzle lights: against the faces of the slots in the cowling's legs, turned to the nozzle.
- Logo light: carrier and board as in A4Tv2, which has the same carrier.
- Extruder: a Galileo 2's motor and gears in another body, so still 9 to 1, with Galileo 2's published
  `rotation_distance`.

## Guesses

- **The hotend is a plain stand-in** for a Bambu-style one. Its outline fits the cowling, but its heat sink,
  heater and sock are only roughly right.
- **The umbilical.** There's one loose cable instead of the X and Y chains, because nothing on this
  toolhead holds a chain's end. Its route, from the top of the Z chain to the arm of the board's
  mount, its 610 mm and its 7 mm width are guesses.
- The blowers' and fan's top speed: 12,000 rpm.
- Lights: the same chain of three as a Stealthburner has. The diffuser is a stand-in.
- Screws: their lengths come from the depth of the holes. The square nuts in the cowling aren't modeled.
- Colors: the cowling and extruder body are the accent color, the other printed parts dark.
- How the wires run between the board, fans and hotend isn't modeled.

## The EBB36

Its plugs face away from the motor, with the board on the WristWatch mount's two bosses. The other way
round they'd run into the mount. The parts catalog has it the same way.

## Room to move

`tools/catalog` checks what the toolhead comes near over its whole travel. On a 330 mm frame, in mm:

| Against | Stealthburner | A4T, stock idlers | A4T, Beefy idlers |
|---|---|---|---|
| Front idlers | 0.58 | touches in the front corners | 5.78 |
| X beam and joints | 2.09 | 5.83 | 5.83 |
| Gantry | 11.43 | 11.6 | 11.6 |
| Bed | 2.36 | 1.63 | 1.63 |
