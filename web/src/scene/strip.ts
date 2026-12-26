/** Where the case light's strip goes between a printer's corner posts, in meters: the middle and the
 * length. 70 mm shorter than the posts are apart, as on the 330 mm printer it was made for. */
export function stripBetween(corners: { at: readonly number[] }[]): { x: number; width: number } {
  if (!corners.length) return { x: 0.167, width: 0.4 };
  const xs = corners.map((c) => c.at[0]), left = Math.min(...xs) / 1000, right = Math.max(...xs) / 1000;
  return { x: (left + right) / 2, width: right - left - 0.07 };
}
