# Voron 2.4 in five sizes, from Voron's 250 mm CAD

Voron publishes the 2.4r2 only as a 250 mm machine. `assembly.toml` says how it becomes the other
sizes, `../voron24-<size>/frame.toml` gives each size, `tools/cad/resize.py` does the work, and
`tools/cad/check_size.py` checks the result against `sizes.toml` and checks that every screw still
sits where it did. All five sizes pass.

| Frame | Build space, mm | Where the size is from |
|---|---|---|
| `voron24-250` | 250 x 250 x 220 | Published; everything else starts here |
| `voron24-350` | 350 x 350 x 330 | Published lengths. SIM voron-24's frame |
| `voron24-330` | 330 x 330 x 300 | Worked out in Voron's own steps. Some kits have this size |
| `voron24-330-tall` | 330 x 330 x 470 | Worked out: 500 nominal height. SIM ten-color's frame |
| `voron24-200` | 200 x 200 x 170 | Worked out: every length 50 mm under the 250's |

`../voron24-350-a4t/` and the other `../voron24-350-*/` are the same frame file as the 350 with another toolhead
or other front idlers.

## Lengths

Rows marked * are worked out on every size but the 250; the rest are published for 250 and 350.

| Part, mm | 200 | 250 | 330 | 330-tall | 350 |
|---|---|---|---|---|---|
| Outside width of the frame | 360 | 410 | 490 | 490 | 510 |
| Uprights, four; the frame's height | 380 | 430 | 510 | 680 | 530 |
| Between the corners, ten | 320 | 370 | 450 | 450 | 470 |
| Gantry: along Y (two), X, rear | 300, 280, 190 | 350, 330, 240 | 430, 410, 320 | 430, 410, 320 | 450, 430, 340 |
| Rails: Z (four); X and Y (three) | 250; 250 | 300; 300 | 380; 380 | 550; 380 | 400; 400 |
| Bed plate | 204 | 254 | 334 | 334 | 355 |
| A and B belts between the clamps * | 1280 | 1480 | 1800 | 1800 | 1880 |
| Z belts between the clamps * | 759 | 859 | 1019 | 1359 | 1059 |
| Cable chain links: Z, Y, X * | 18, 13, 19 | 21, 16, 21 | 26, 20, 27 | 35, 20, 27 | 28, 21, 28 |

- **250 and 350** come from Voron's panel drawings and a kit shop's parts lists, linked in `sizes.toml`.
  With the shop's 300 list, every part steps by exactly 50 mm a size.
- **330 and 200** take the same steps. Nobody we found publishes a cut list for either.
- **Usable height is 30 mm less than the bed's width** on the 330 (300) and the 200 (170), as on
  Voron's 250. That rule gives the tall one its 500 nominal, so its uprights and Z rails are 170 mm
  longer than the 330's. The 550 mm rails are worked out too.
- **Chains** have the fewest links that still fold at the far end of travel. Real ones may be longer.

Corners stay as they are; middles move by half, right, rear and top by all of it. A handful of parts
have a share of their own because Voron's 350 parts put their holes elsewhere: see `zone` and `place`.

## Guesses

On every size:
- Where the power supply, relay, Pi and Octopus sit on their rails.
- The heater mat's size: it grows with the bed (Voron's 350 mat is 300 x 300).
- The X and Y cable chains, exhaust filter, spool holder on the back and microswitch endstop pod.
- The X chain's end is moved 22 mm up onto Galileo 2's cable anchor. Its screw holes are 2.9 mm off.
- Colors: main parts dark gray, accents red, as in Voron's CAD; the frame is bare aluminum.
- The toolhead is `../toolhead-stock` on every frame but those with another one in their name.

On the 330s:
- The skirts are the 350's with the honeycomb squeezed by 10 mm in each piece.

On the 200:
- **The electronics layout is ours.** Voron's runs into the Z motors. The Octopus sits between the
  front motors, the 5 V supply on its left, the relay on its right, the Pi at the back left, and
  the two DIN rails are 3.5 and 10.6 mm further forward.
- The skirts are the 250's with one 25 mm repeat of the honeycomb cut out. At the back only the plain
  middle with the logo is left.
- The Bowden tube's holder is slid 28 mm along its slot, clear of the exhaust.
- A few screws and nuts are left out where the shorter part has no room for their hole.

## structure.json

Written by `tools/cad/structure.py` from `machine.toml` (what each part is) and the CAD's shapes (where
it is). Belts are followed round their own outline, so names play no part in the order of the wheels.

- The model's origin is a fixed point on the X carriage, with the gantry where the CAD has it. In printer
  axes that's `model.origin`, which holds for every file listed. `nozzle.at` is the nozzle's tip:
  0.49 mm under the origin on a Stealthburner, 1.81 above it on the A4T.
- The toolhead's own entries are in its folder's `machine.toml`, so a frame can take another toolhead.
- A `frame.toml` with `like` is another build of the same frame file: `toolhead` replaces the
  toolhead, `swap` adds files whose parts replace the frame's, and `model.without` lists what they replace.
- Z belts end on the gantry, at the clamps on its half of the ball joints.
- `build` is the build space. Klipper's own limits can differ by a few mm.
