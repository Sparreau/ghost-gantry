// A Voron 2.4r2 structure from the positions in Voron's published CAD, for proving the rig before
// the CAD import delivers catalog/voron24-<size>/structure.json, and as its reference afterwards.
//
// Source: VoronDesign/Voron-2, Voron_2.4r2_Assembly.step, which is the 250 mm machine. Its X and Y
// origin is the bed's front-left corner, the same as the printer's. Bigger machines have the same
// parts further apart: `grow` is added on the right, at the back and at the top.
// Toolhead numbers: VORON_Tap_R8.step and Galileo 2 Extruder.step.
import type { Belt, Body, Carriage, Chain, Motor, Rail, Structure, V3, Wheel } from '../structure.ts';

export interface Voron24Options { size?: number; name?: string }

export function voron24(options: Voron24Options = {}): Structure {
  const size = options.size ?? 350;
  const grow = size - 250;
  const R = (x: number) => x + grow; // things on the right
  const B = (y: number) => y + grow; // things at the back
  const T = (z: number) => z + grow; // things at the top
  const nozzle: V3 = [127, 131.1, 26.92];

  const bodies: Body[] = [
    { id: 'frame', label: 'Frame', motion: { type: 'fixed' } },
    { id: 'gantry', label: 'Gantry', parent: 'frame', motion: { type: 'gantry' } },
    ...[0, 1, 2, 3].map((i): Body => ({
      id: `z${i}_carriage`, label: `Z carriage, ${['front left', 'rear left', 'rear right', 'front right'][i]}`, parent: 'frame', motion: { type: 'corner', corner: `z${i}` },
    })),
    { id: 'x_beam', label: 'X beam', parent: 'gantry', motion: { type: 'slide', by: 'y', axis: [0, 1, 0] } },
    { id: 'x_carriage', label: 'X carriage', parent: 'x_beam', motion: { type: 'slide', by: 'x', axis: [1, 0, 0] } },
    { id: 'toolhead', label: 'Toolhead', parent: 'x_carriage', motion: { type: 'slide', by: 'tap', axis: [0, 0, 1] } },
  ];

  for (const b of bodies) b.nodes = [`standin ${b.id}`];

  // A and B belts. An F695 stack is two flanged bearings: 13 mm across, 15 over the flanges.
  const f695 = (id: string, body: string, x: number, y: number, z: number): Wheel =>
    ({ id, kind: 'bearing', body, center: [x, y, z], axis: [0, 0, 1], width: 7.6, radius: 6.5, flange: 7.5, bore: 5 });
  const idler20 = (id: string, body: string, center: V3, axis: V3, width: number): Wheel =>
    ({ id, kind: 'idler', body, center, axis, width, teeth: 20, bore: 5, flange: 7.5 });
  const zB = 73, zA = 83;
  const wheels: Wheel[] = [
    idler20('b_joint_left', 'x_beam', [-35.88, 153.48, zB], [0, 0, 1], 7),
    f695('b_front', 'gantry', -49, -7.5, zB),
    f695('b_rear_left', 'gantry', -49.173, B(362.53), zB),
    { id: 'b_pulley', kind: 'pulley', body: 'gantry', center: [-19, B(347.04), zB], axis: [0, 0, 1], width: 7, teeth: 20, bore: 5, flange: 8, shaft: 'stepper_x' },
    f695('b_drive', 'gantry', -12.173, B(362.507), zB),
    f695('b_rear_right', 'gantry', R(303.173), B(362.53), zB),
    f695('b_joint_right', 'x_beam', R(303.173), 166.6, zB),

    idler20('a_joint_right', 'x_beam', [R(289.88), 153.48, zA], [0, 0, 1], 7),
    f695('a_front', 'gantry', R(303), -7.5, zA),
    f695('a_rear_right', 'gantry', R(303.173), B(362.53), zA),
    { id: 'a_pulley', kind: 'pulley', body: 'gantry', center: [R(273), B(347.04), zA], axis: [0, 0, 1], width: 7, teeth: 20, bore: 5, flange: 8, shaft: 'stepper_y' },
    f695('a_drive', 'gantry', R(266.173), B(362.507), zA),
    f695('a_rear_left', 'gantry', -49.173, B(362.53), zA),
    f695('a_joint_left', 'x_beam', -49.173, 166.6, zA),
  ];
  // The free belt starts at the edge of the X carriage, in line with the wheel it comes from.
  const toothY = 153.48 + 20 / Math.PI, backY = 166.6 - 6.5 - (1.38 - 0.75 - 0.254);
  const edge = [105.4, 148.6];
  const wheel = (id: string, contact: 'teeth' | 'back') => ({ wheel: id, contact });
  const belts: Belt[] = [
    {
      id: 'b_belt', label: 'B belt', body: 'gantry', normal: [0, 0, 1], teeth_side: 'left', width: 6,
      path: [
        { anchor: { body: 'x_carriage', at: [edge[0], toothY, zB] } },
        wheel('b_joint_left', 'teeth'), wheel('b_front', 'back'), wheel('b_rear_left', 'back'), wheel('b_pulley', 'teeth'),
        wheel('b_drive', 'back'), wheel('b_rear_right', 'back'), wheel('b_joint_right', 'back'),
        { anchor: { body: 'x_carriage', at: [edge[1], backY, zB] } },
      ],
    },
    {
      id: 'a_belt', label: 'A belt', body: 'gantry', normal: [0, 0, 1], teeth_side: 'right', width: 6,
      path: [
        { anchor: { body: 'x_carriage', at: [edge[1], toothY, zA] } },
        wheel('a_joint_right', 'teeth'), wheel('a_front', 'back'), wheel('a_rear_right', 'back'), wheel('a_pulley', 'teeth'),
        wheel('a_drive', 'back'), wheel('a_rear_left', 'back'), wheel('a_joint_left', 'back'),
        { anchor: { body: 'x_carriage', at: [edge[0], backY, zA] } },
      ],
    },
  ];

  // Z drives, in the order front left, rear left, rear right, front right.
  const right = [false, false, true, true], back = [false, true, true, false];
  const motors: Motor[] = [
    { id: 'stepper_x', body: 'gantry', center: [-19, B(347.04), 62], axis: [0, 0, 1] },
    { id: 'stepper_y', body: 'gantry', center: [R(273), B(347.04), 62], axis: [0, 0, 1] },
  ];
  const rails: Rail[] = [], carriages: Carriage[] = [];
  const corners: Structure['corners'] = [];
  for (let i = 0; i < 4; i++) {
    const x = right[i] ? R(305.2) : -51.2, side = right[i] ? 1 : -1;
    const y = back[i] ? B(328) : 5.9, out = back[i] ? 1 : -1;
    const loopY = back[i] ? B(355.5) : -21.5;
    const motorX = right[i] ? R(264.2) : -10.2;
    const motorId = i ? `stepper_z${i}` : 'stepper_z';
    const r = 20 / Math.PI, run = x + side * r;
    motors.push({ id: motorId, body: 'frame', center: [motorX, loopY - out * 20, -87.1], axis: [0, out, 0] });
    wheels.push(
      { id: `z${i}_motor_pulley`, kind: 'pulley', body: 'frame', center: [motorX, loopY, -87.1], axis: [0, out, 0], width: 7, teeth: 16, bore: 5, flange: 6.95, shaft: motorId },
      { id: `z${i}_big_pulley`, kind: 'pulley', body: 'frame', center: [x, loopY, -88.1], axis: [0, out, 0], width: 7, teeth: 80, bore: 5, flange: 27.5, shaft: `z${i}_drive` },
      { id: `z${i}_pulley`, kind: 'pulley', body: 'frame', center: [x, y, -88.1], axis: [0, out, 0], width: 10, teeth: 20, bore: 5, flange: 8, shaft: `z${i}_drive` },
      idler20(`z${i}_idler`, 'frame', [x, y, T(337.08)], [0, 1, 0], 10),
    );
    belts.push(
      {
        id: `z${i}_belt`, label: 'Z belt', body: 'frame', normal: [0, 1, 0], teeth_side: right[i] ? 'left' : 'right', width: 9,
        path: [
          { anchor: { body: 'gantry', at: [run, y, 57.3] } },
          wheel(`z${i}_pulley`, 'teeth'), wheel(`z${i}_idler`, 'teeth'),
          { anchor: { body: 'gantry', at: [run, y, 93] } },
        ],
      },
      {
        id: `z${i}_loop`, label: 'Z drive belt', body: 'frame', normal: [0, 1, 0], teeth_side: 'left', width: 6,
        path: [wheel(`z${i}_motor_pulley`, 'teeth'), wheel(`z${i}_big_pulley`, 'teeth')],
      },
    );
    const railX = right[i] ? R(322) : -68, face = back[i] ? B(352) : -18;
    rails.push({ id: `z${i}_rail`, body: 'frame', start: [railX, face, -35.5], end: [railX, face, T(264.5)], up: [0, -out, 0], size: 'MGN9' });
    carriages.push({ id: `z${i}_block`, rail: `z${i}_rail`, body: `z${i}_carriage`, center: [railX, face - out * 6, 23.35], size: 'MGN9H' });
    corners.push({ id: `z${i}`, motor: motorId, at: [railX, y, 44.5] });
  }
  rails.push(
    { id: 'y_rail_left', body: 'gantry', start: [-68, 17, 67.91], end: [-68, B(317), 67.91], up: [0, 0, -1], size: 'MGN9' },
    { id: 'y_rail_right', body: 'gantry', start: [R(322), 17, 67.91], end: [R(322), B(317), 67.91], up: [0, 0, -1], size: 'MGN9' },
    { id: 'x_rail', body: 'x_beam', start: [-23, 173, 77.91], end: [R(277), 173, 77.91], up: [0, -1, 0], size: 'MGN12' },
    // Tap's rail is fixed to the carriage, and its block lifts with the toolhead.
    { id: 'tap_rail', body: 'x_carriage', start: [127, 152.4, 55], end: [127, 152.4, 105], up: [0, -1, 0], size: 'MGN9' },
  );
  carriages.push(
    { id: 'y_block_left', rail: 'y_rail_left', body: 'x_beam', center: [-68, 167.15, 62], size: 'MGN9H' },
    { id: 'y_block_right', rail: 'y_rail_right', body: 'x_beam', center: [R(322), 167.15, 62], size: 'MGN9H' },
    { id: 'x_block', rail: 'x_rail', body: 'x_carriage', center: [127, 165, 77.91], size: 'MGN12H' },
    { id: 'tap_block', rail: 'tap_rail', body: 'toolhead', center: [127, 146.4, 80], size: 'MGN9H' },
  );

  // Galileo 2: a 9 tooth motor gear, three 31 tooth planets in a fixed 72 tooth ring, 9 to 1. The
  // carrier turns the hobbed gear, which pushes the filament down its right side. A plain bearing
  // presses the filament against it.
  const gx = 120.314, gz = 127.135, axis: V3 = [0, -1, 0];
  motors.push({ id: 'extruder', body: 'toolhead', center: [gx, 183, gz], axis, turns: -1 });
  wheels.push({ id: 'sun', kind: 'gear', body: 'toolhead', center: [gx, 158.2, gz], axis, width: 7, teeth: 9, radius: 2.25, shaft: 'extruder' });
  for (let i = 0; i < 3; i++) {
    const a = ((-39 + 120 * i) * Math.PI) / 180;
    wheels.push({
      id: `planet_${i + 1}`, kind: 'gear', body: 'toolhead', center: [gx + 10.14 * Math.cos(a), 158.2, gz + 10.14 * Math.sin(a)], axis, width: 6, teeth: 31, radius: 7.75, bore: 5,
      planet: { sun: 'sun', ring_teeth: 72, carrier: 'drive' },
    });
  }
  const filament = 127;
  wheels.push(
    { id: 'drive_gear', kind: 'gear', body: 'toolhead', center: [gx, 139, gz], axis, width: 8, teeth: 27, radius: 6.45, bore: 5, shaft: 'drive' },
    { id: 'pressure_bearing', kind: 'bearing', body: 'toolhead', center: [filament + 0.7 + 5.5, 139, gz], axis, width: 4, radius: 5.5, bore: 5, filament: { pushed_by: 'drive_gear', per_turn: 46.7 } },
  );

  const top = B(323.5);
  const chains: Chain[] = [
    {
      id: 'z_chain', kind: 'chain', from: { body: 'frame', at: [142.8, B(339), -22], dir: [0, 0, 1] },
      to: { body: 'gantry', at: [218.8, B(339), 70], dir: [0, 0, 1] }, length: 560 + grow, width: 20, height: 15, pitch: 20,
    },
    {
      id: 'y_chain', kind: 'chain', from: { body: 'gantry', at: [R(322), top, 96], dir: [0, -1, 0] },
      to: { body: 'x_beam', at: [R(322), 184, 128], dir: [0, -1, 0] }, length: 340 + grow * 1.05, width: 17, height: 13, pitch: 15,
    },
    {
      id: 'umbilical', kind: 'cable', from: { body: 'gantry', at: [R(268), B(366), 100], dir: [0, 0, 1] },
      to: { body: 'toolhead', at: [127, 168, 156], dir: [0, 0.25, 1] }, length: 640 + grow, width: 7,
    },
  ];

  return {
    schema: 1,
    printer: options.name ?? `voron24-${size}`,
    source: 'Voron_2.4r2_Assembly.step, VORON_Tap_R8.step and Galileo 2 Extruder.step, positions only',
    pose: { xyz: nozzle },
    build: { min: [0, 0, 0], max: [size, size, 240 + grow] },
    nozzle: { body: 'toolhead', at: nozzle },
    corners, bodies, motors, wheels, belts, rails, carriages, chains,
    fans: [
      { id: 'hotend_fan', body: 'toolhead', center: [127, 97.75, 70.1], axis: [0, -1, 0], kind: 'axial', radius: 18.4, hub_radius: 10.5, depth: 8, blades: 7, max_rpm: 7000 },
      { id: 'part_fan', stream: 'fan', body: 'toolhead', center: [127, 104, 116], axis: [0, -1, 0], kind: 'blower', radius: 16.5, hub_radius: 9.5, depth: 11, blades: 29, max_rpm: 6500 },
      { id: 'controller_fan', body: 'frame', center: [R(326), 227, -88.9], axis: [1, 0, 0], kind: 'axial', radius: 27, hub_radius: 14, depth: 14, blades: 7, max_rpm: 4200 },
      { id: 'controller_fan2', stream: 'controller_fan', body: 'frame', center: [R(326), 107, -88.9], axis: [1, 0, 0], kind: 'axial', radius: 27, hub_radius: 14, depth: 14, blades: 7, max_rpm: 4200 },
    ],
    lights: [
      { stream: 'sb_leds', index: 0, body: 'toolhead', center: [127, 89.4, 97.5], normal: [0, -1, 0], size: [9, 9] },
      { stream: 'sb_leds', index: 1, body: 'toolhead', center: [113, 112, 41], normal: [0.35, 0.1, -1], size: [5, 5] },
      { stream: 'sb_leds', index: 2, body: 'toolhead', center: [141, 112, 41], normal: [-0.35, 0.1, -1], size: [5, 5] },
    ],
    displays: [{
      id: 'mini12864', body: 'frame', center: [114 + grow / 2, -40.2, -88], normal: [0, -1, 0], up: [0, 0, 1], size: [53, 28],
      backlight: { stream: 'fysetc_mini12864', index: 0 },
    }],
    hot: [
      { stream: 'extruder', part: 'nozzle', body: 'toolhead', nodes: ['nozzle'] },
      { stream: 'extruder', part: 'heater', body: 'toolhead', nodes: ['heater_block'] },
      { stream: 'heater_bed', part: 'bed', body: 'frame', nodes: ['bed_plate'] },
    ],
  };
}
