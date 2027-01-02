import { test } from 'node:test';
import assert from 'node:assert/strict';
import { printerUrl } from '../src/app/printers.ts';

test('printer navigation keeps display options and drops the old link and replay', () => {
  assert.equal(printerUrl('http://127.0.0.1/?printer=a&q=low&quick=one&state=old', 'b'), 'http://127.0.0.1/?printer=b&q=low');
});
