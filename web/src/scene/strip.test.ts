import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { stripBetween } from './strip.ts';

test('the case light fits between the corner posts of every size of printer', () => {
  for (const [name, mm] of [['voron24-250', 320], ['voron24-330', 400], ['voron24-350', 420]] as const) {
    const { corners } = JSON.parse(readFileSync(new URL(`../../../catalog/${name}/structure.json`, import.meta.url), 'utf8')) as { corners: { at: number[] }[] };
    const { x, width } = stripBetween(corners), posts = corners.map((c) => c.at[0] / 1000);
    assert.equal(Math.round(width * 1000), mm, name);
    assert.ok(x - width / 2 > Math.min(...posts) + 0.03 && x + width / 2 < Math.max(...posts) - 0.03, `${name}: it reaches a post`);
  }
});
