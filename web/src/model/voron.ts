import type { MaterialTable } from './types';

// Which way was up on the print bed, in the model's axes (Y up, front toward +Z). Found by matching
// each CAD part to its published STL, which is in print orientation (Voron-Stealthburner 1572a42,
// Voron-Tap 29e9000, Galileo2 98f8a37). Printed parts not listed here are assumed to print upright.
const FACE_DOWN: [number, number, number] = [0, 0, -1];
const FACE_UP: [number, number, number] = [0, 0, 1];
const ABS = 'ABS, 3D printed';

/** For converted CAD with the finishes the converter knows; `cad` keeps what the file says. */
export const VORON_TABLE: MaterialTable = {
  fallback: 'cad',
  rules: [
    { match: 'LED_Diffuser$|LED_Diffuser:\\d+$', material: 'led-diffuser', label: 'Clear plastic, 3D printed' },
    { match: 'stealthburner_body|LED_Carrier|LED_Diffuser_Mask', material: 'cad', printUp: FACE_DOWN, label: ABS },
    { match: 'Tap_Center|Center-(left|right)|Upper_(PCB|optical|D2HW)|Tap_Front|belt cover', material: 'cad', printUp: FACE_DOWN, label: ABS },
    { match: 'front_body|front_bearing_holder|rear_half_g2', material: 'cad', printUp: FACE_DOWN, label: ABS },
    { match: 'idler_bearing_cover|front_half_g2|rear_body|cable_cover|cable_chain', material: 'cad', printUp: FACE_UP, label: ABS },
    { match: '(RevoVoron|Dragon|Rapido|V6)\\w*_Front', material: 'cad', printUp: FACE_DOWN, label: ABS },
    { match: '(RevoVoron|Dragon|Rapido|V6)\\w*_Rear', material: 'cad', printUp: FACE_UP, label: ABS },
    { match: 'x_carriage_frame_left', material: 'cad', printUp: [1, 0, 0], label: ABS },
    { match: 'x_carriage_frame_right', material: 'cad', printUp: [-1, 0, 0], label: ABS },
    { match: '5015 fan', material: 'blower-plastic', label: 'Molded black plastic' },
    { match: 'fan (impeller|frame|housing)', material: 'fan-plastic', label: 'Molded black plastic' },
    { match: 'Gear[^/]*$', material: 'gear-steel', label: 'Hardened steel' },
    // The frame around it. `[^/]*$` keeps a rule to the part's own name: screws sit inside the part they hold.
    { match: '(HFSB5|extrusion)[^/]*$', material: 'frame', label: 'Aluminum, anodized' },
    { match: 'MGN\\d+[^/]*$', material: 'ground-steel', label: 'Hardened steel, ground' },
    { match: '6020 (Housing|Impeller)[^/]*$', material: 'fan-plastic', label: 'Molded black plastic' },
    { match: '(Meanwell RS-25|SSR Mount Bracket)[^/]*$', material: 'sheet-metal', label: 'Sheet metal' },
    { match: '[BSF]HCS[^/]*$', material: 'black-steel', label: 'Steel, black oxide' },
    { match: '/Octopus$', material: 'board-black', label: 'Circuit board' },
    { match: '(IGUS|Cable Chain|Chain Link|10x11)[^/]*$', material: 'chain-plastic', label: 'Molded black plastic' },
    { match: '(625 2RS|F695|5x60 Shaft)[^/]*$', material: 'bearing-steel', label: 'Bearing steel' },
    { match: 'Magnet Sheet$', material: 'rubber', label: 'Magnetic rubber' },
    { match: 'Flex Sheet$', material: 'pei', label: 'Spring steel with textured PEI' },
    { match: 'Bearing Block[^/]*$', material: 'cad', label: ABS },
    { match: '(Bearing|MR1\\d\\dZZ|\\bPin\\b)[^/]*$', material: 'bearing-steel', label: 'Bearing steel' },
  ],
};
