// Every real structure in the catalog, for tests.
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Structure } from '../structure.ts';

const root = fileURLToPath(new URL('../../../../catalog/', import.meta.url));
export const catalog = (): Structure[] => globSync('*/structure.json', { cwd: root }).sort().map((f) => JSON.parse(readFileSync(join(root, f), 'utf8')) as Structure);
