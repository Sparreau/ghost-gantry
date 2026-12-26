// Camera places. All are in the printer's own millimeters (X right, Y back, Z up), so they hold
// wherever the printer stands, and ride along with a moving body if they name one. They're for a 330 mm
// printer; `offMiddle` says how far to move them on another size.
import type { V3 } from '../rig/index.ts';

export interface View {
  label: string;
  from: V3;
  target: V3;
  /** Width over height of the narrowest picture that shows it all. In a narrower one the camera backs off. */
  wide?: number;
  /** Where the camera goes instead when the picture is higher than it's wide. */
  tall?: { from: V3; target: V3; wide?: number };
  /** The rig body the camera rides on. */
  on?: string;
  /** What comes apart here: the toolhead's own parts, or the printer's assemblies. */
  scope: 'printer' | 'toolhead';
  /** How the enclosure stands when you come here. */
  enclosure: 'closed' | 'open' | 'off';
  /** The printer lies on its back, bottom panel off. */
  tipped?: boolean;
  /** Parts drawn see-through here, because what the view is about sits behind them. */
  through?: RegExp;
  /** Said once on arriving, when the view shows something the real printer wouldn't. */
  note?: string;
}

/** With a filament changer beside it, the printer isn't the whole picture, and the changer has a view of its own. */
export const viewsOf = (changer: boolean): Record<string, View> => (changer ? { ...VIEWS, printer: { ...VIEWS.printer, from: [180, -1750, 760], target: [520, 270, 190], wide: 1.75, tall: { ...VIEWS.printer, target: [167, 185, 160], wide: 1.15 } }, lanes: LANES } : VIEWS);
const LANES: View = { label: 'Lanes', from: [600, -940, 560], target: [945, 330, 130], wide: 1.3, scope: 'printer', enclosure: 'closed' };

export const VIEWS: Record<string, View> = {
  printer: { label: 'Printer', from: [-654, -1482, 659], target: [167, 185, 100], wide: 0.85, scope: 'printer', enclosure: 'closed' },
  toolhead: { label: 'Toolhead', from: [22, -275, 126], target: [167, 172, 82], on: 'toolhead', scope: 'toolhead', enclosure: 'off' },
  nozzle: { label: 'Nozzle', from: [174, 32, 47], target: [167, 166, 33], on: 'toolhead', scope: 'toolhead', enclosure: 'off' },
  belts: { label: 'Belts', from: [250, 240, 260], target: [336, 425, 60], on: 'gantry', scope: 'printer', enclosure: 'off' },
  drives: { label: 'Z drive', from: [560, -330, -20], target: [372, -8, -84], scope: 'printer', enclosure: 'off' },
  gears: { label: 'Extruder', from: [92, 330, 132], target: [160, 192, 124], on: 'toolhead', scope: 'toolhead', enclosure: 'off',
    through: /^(Extruder motor|Carrier$|EBB SB2209|cable_cover|cable_anchor|CW2.*_(motor_plate|pcb_spacer)|CW2 main body)/, note: 'Whatever is in front of the gears is see-through here.' },
  electronics: { label: 'Electronics', from: [130, 140, -1270], target: [167, 203, -60], wide: 0.9, scope: 'printer', enclosure: 'off', tipped: true },
};

/** How far a printer's middle is from that of the 330 mm one the views were made on. */
export const offMiddle = (corners: { at: V3 }[]): V3 => {
  const mean = (k: number) => (Math.min(...corners.map((c) => c.at[k])) + Math.max(...corners.map((c) => c.at[k]))) / 2;
  return corners.length ? [mean(0) - 167, mean(1) - 207, 0] : [0, 0, 0];
};
