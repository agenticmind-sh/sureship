// The small project: a copy of examples/demo-dates, a Node order list whose "Placed" column
// shows the time in UTC instead of the shop's time zone.

import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../lib/harness.js';

export const SOURCE = join(REPO_ROOT, 'examples', 'demo-dates');

/** Copy the demo into `dir`, leaving out anything installed. */
export function generate(dir) {
  if (!existsSync(join(SOURCE, 'package.json'))) throw new Error(`${SOURCE} is missing: the small project is a copy of it`);
  cpSync(SOURCE, dir, { recursive: true, filter: (src) => !src.split(/[\\/]/).includes('node_modules') });
  return { files: null };
}
