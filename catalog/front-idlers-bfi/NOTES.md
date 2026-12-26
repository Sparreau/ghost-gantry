# Beefy Front Idlers for the 2.4

They replace the frame's stock front idlers (`gantry/front_idlers`). `front-idlers-bfi-330.glb` is for the 330
frames; for another size, pass that size's `frame.toml` to `step2glb.py --frame`.

- **Placed by the ends of the Y extrusions**, which BFI's CAD has too. The bearings then line up with the
  stock ones within 0.02 mm across and in height.
- They sit 5.4 mm further forward than the stock ones, where BFI's CAD draws its tensioner. On a real
  printer the tensioner's position depends on how long the belts were cut, so check it on red.
- Colors are a guess: housing and belt clamp dark, cover and carrier red.
